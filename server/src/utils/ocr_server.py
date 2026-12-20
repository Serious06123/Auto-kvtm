import os
import sys

# Ép console Windows dùng UTF-8 để in tiếng Việt không bị sập (Fix UnicodeEncodeError)
if hasattr(sys.stdout, 'reconfigure'):
    sys.stdout.reconfigure(encoding='utf-8')
if hasattr(sys.stderr, 'reconfigure'):
    sys.stderr.reconfigure(encoding='utf-8')

# TRÓI CỔ AI: Giới hạn lượng CPU nó được phép sử dụng (phải đặt trước khi nạp torch/easyocr/cv2)
os.environ['OMP_NUM_THREADS'] = '1'
os.environ['MKL_NUM_THREADS'] = '1'

import base64
import re
import threading
import traceback
import cv2
import easyocr
import numpy as np
import torch
from flask import Flask, request, jsonify

torch.set_num_threads(1)
cv2.setNumThreads(1)

app = Flask(__name__)

print("Đang nạp mô hình PyTorch EasyOCR... Vui lòng đợi khoảng 5-10 giây!")
# gpu=False for max compatibility if CUDA isn't set up.
reader = easyocr.Reader(['en'], gpu=False)
print("Thành công! Máy chủ AI đã sẵn sàng hoạt động ở cổng 5000.")

@app.route('/ping', methods=['GET'])
def ping():
    return jsonify({"success": True})

@app.route('/exit', methods=['GET'])
def exit_server():
    print("[Hệ thống] Nhận được lệnh tắt AI từ Auto Node.js. Tắt máy chủ!")
    # Chạy ngầm tắt sau 1 giây
    threading.Timer(1.0, lambda: os._exit(0)).start()
    return jsonify({"success": True})

@app.route('/ocr', methods=['POST'])
def run_ocr():
    try:
        data = request.get_json()
        img = None
        
        # Hỗ trợ nhận ảnh qua RAM (Base64) - Tốc độ bàn thờ, 0% CPU rác
        if data and 'image_base64' in data:
            img_data = base64.b64decode(data['image_base64'])
            np_arr = np.frombuffer(img_data, np.uint8)
            img = cv2.imdecode(np_arr, cv2.IMREAD_COLOR)
        elif data and 'image_path' in data:
            # Hỗ trợ ngược cho bản cũ nếu cần (giới hạn trong thư mục dự án)
            root_dir = os.path.abspath(os.path.join(os.path.dirname(__file__), "../../../"))
            abs_img = os.path.abspath(str(data['image_path']))
            if os.path.commonpath([root_dir, abs_img]) != root_dir:
                return jsonify({"error": "Đường dẫn ảnh không hợp lệ"}), 400
            img = cv2.imread(abs_img)
            
        if img is None:
            return jsonify({"error": "Không có dữ liệu ảnh hợp lệ"}), 400
            
        # Cắt vùng số lượng nguyên liệu kho theo hệ đa độ phân giải Gate 0 (renderScale = min(W/1280, H/600))
        h, w = img.shape[:2]
        crop_rect = data.get('crop_rect') if isinstance(data, dict) else None

        if isinstance(crop_rect, dict) and all(k in crop_rect for k in ('x', 'y', 'w', 'h')):
            cx = max(0, min(w - 1, int(round(float(crop_rect['x'])))))
            cy = max(0, min(h - 1, int(round(float(crop_rect['y'])))))
            cw = max(1, min(w - cx, int(round(float(crop_rect['w'])))))
            ch = max(1, min(h - cy, int(round(float(crop_rect['h'])))))
            cropped = img[cy:cy + ch, cx:cx + cw]
        else:
            # Fallback: hỗ trợ cả 1:1 (1000x1000 cũ) lẫn Gate 0 đa độ phân giải
            aspect = max(w, h) / float(max(1, min(w, h)))
            if abs(aspect - 1.0) < 0.05:
                img_1000 = cv2.resize(img, (1000, 1000)) if (w != 1000 or h != 1000) else img
                cropped = img_1000[405:430, 17:242]
            else:
                # Fallback tự tính theo Gate 0 FIXED_CENTER readkho (dx=-622..-324, dy=-119..-87)
                landscape_w = max(w, h)
                landscape_h = min(w, h)
                render_scale = min(landscape_w / 1280.0, landscape_h / 600.0)
                design_w = max(1, int(round(landscape_w / render_scale)))
                design_h = max(1, int(round(landscape_h / render_scale)))
                d_left = max(0, int(round(design_w / 2.0 - 622)))
                d_top = max(0, int(round(design_h / 2.0 - 119)))
                d_w = 298
                d_h = 32
                sx = max(0, min(landscape_w - 1, int(round(d_left * render_scale))))
                sy = max(0, min(landscape_h - 1, int(round(d_top * render_scale))))
                sw = max(1, min(landscape_w - sx, int(round(d_w * render_scale))))
                sh = max(1, min(landscape_h - sy, int(round(d_h * render_scale))))
                if w >= h:
                    cropped = img[sy:sy + sh, sx:sx + sw]
                else:
                    cropped = img[sx:sx + sw, sy:sy + sh]

        # Phóng đại 2x nếu dải chữ số nhỏ (VD màn hình 800x600 / 1024x768) giúp EasyOCR đọc nét hơn
        upscale_min_h = int(data.get('upscale_min_h', 42)) if isinstance(data, dict) else 42
        if cropped.shape[0] < upscale_min_h:
            scale_f = max(2, int(np.ceil(float(upscale_min_h) / max(1, cropped.shape[0]))))
            cropped = cv2.resize(cropped, (cropped.shape[1] * scale_f, cropped.shape[0] * scale_f), interpolation=cv2.INTER_CUBIC)

        # LƯU ẢNH CẮT GỌN (Dùng để đối chiếu OCR)
        try:
            raw_device_id = str(data.get('device_id', 'unknown'))
            raw_k_type = str(data.get('type', '1'))
            device_id = re.sub(r'[^a-zA-Z0-9._-]', '_', raw_device_id)
            k_type = re.sub(r'[^a-zA-Z0-9._-]', '_', raw_k_type)
            # Tìm đường dẫn repo (E:\Auto-kvtm) từ folder hiện tại (server/src/utils)
            root_dir = os.path.abspath(os.path.join(os.path.dirname(__file__), "../../../"))
            save_dir = os.path.join(root_dir, "data_kho")
            if not os.path.exists(save_dir): os.makedirs(save_dir)
            
            save_path = os.path.join(save_dir, f"kho_{k_type}_img_{device_id}.png")
            cv2.imwrite(save_path, cropped)
        except:
            pass # Không để việc lưu ảnh lỗi làm sập cả quá trình OCR
            
        gray = cv2.cvtColor(cropped, cv2.COLOR_BGR2GRAY)
        allowlist = str(data.get('allowlist', '0123456789/')) if isinstance(data, dict) else '0123456789/'
        
        # Đọc chữ bằng AI
        results = reader.readtext(gray, allowlist=allowlist, width_ths=0.1)
        results.sort(key=lambda x: x[0][0][0])
        
        text_parts = [text for (bbox, text, prob) in results]
        final_str = " ".join(text_parts)
        
        return jsonify({
            "success": True,
            "text": final_str
        })
    except Exception as e:
        print("Lỗi OCR Server:")
        traceback.print_exc()
        return jsonify({"error": str(e)}), 500

@app.route('/ocr_batch', methods=['POST'])
def run_ocr_batch():
    try:
        data = request.get_json()
        if not isinstance(data, dict) or 'image_base64' not in data:
            return jsonify({"error": "Thiếu image_base64"}), 400
        crops = data.get('crops')
        if not isinstance(crops, list):
            return jsonify({"error": "crops phải là danh sách"}), 400

        img_data = base64.b64decode(data['image_base64'])
        np_arr = np.frombuffer(img_data, np.uint8)
        img = cv2.imdecode(np_arr, cv2.IMREAD_COLOR)
        if img is None:
            return jsonify({"error": "Không giải mã được ảnh"}), 400

        h, w = img.shape[:2]
        default_allowlist = str(data.get('allowlist', '0123456789/'))
        upscale_min_h = int(data.get('upscale_min_h', 48))
        out = {}

        for item in crops:
            if not isinstance(item, dict) or 'id' not in item:
                continue
            cid = str(item['id'])
            try:
                cx = max(0, min(w - 1, int(round(float(item['x'])))))
                cy = max(0, min(h - 1, int(round(float(item['y'])))))
                cw = max(1, min(w - cx, int(round(float(item['w'])))))
                ch = max(1, min(h - cy, int(round(float(item['h'])))))
                cropped = img[cy:cy + ch, cx:cx + cw]
                if cropped.size == 0:
                    out[cid] = ""
                    continue
                if cropped.shape[0] < upscale_min_h:
                    scale_f = max(2, int(np.ceil(float(upscale_min_h) / max(1, cropped.shape[0]))))
                    cropped = cv2.resize(cropped, (cropped.shape[1] * scale_f, cropped.shape[0] * scale_f), interpolation=cv2.INTER_CUBIC)
                # Nhấn mạnh chữ số màu đỏ/xanh lá sáng viền đen trên bảng gỗ/thùng hàng bằng grayscale có tương phản tốt
                gray = cv2.cvtColor(cropped, cv2.COLOR_BGR2GRAY)
                allowlist = str(item.get('allowlist', default_allowlist))
                results = reader.readtext(gray, allowlist=allowlist, width_ths=0.1)
                results.sort(key=lambda x: x[0][0][0])
                out[cid] = " ".join(text for (bbox, text, prob) in results).strip()
            except Exception:
                out[cid] = ""

        return jsonify({"success": True, "results": out})
    except Exception as e:
        print("Lỗi OCR Batch Server:")
        traceback.print_exc()
        return jsonify({"error": str(e)}), 500

if __name__ == '__main__':
    # Run on localhost, port 5000. 
    app.run(host='127.0.0.1', port=5000, debug=False)
