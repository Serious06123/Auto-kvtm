const fs = require('fs')
const path = require('path')
const crypto = require('crypto')
const Jimp = require('jimp')
const { cv } = require('opencv-wasm')
const { P } = require('../../services/params')

const ICONS_DIR = path.resolve(__dirname, './icons')
const ICONS_BANDO_DIR = path.resolve(__dirname, './icons_bando')
const CATALOG_PATH = path.join(ICONS_DIR, 'catalog.json')
const UNKNOWN_DIR = path.resolve(__dirname, '../../../../data/unknown_icons')

let catalogCache = null
let catalogMtimeMs = 0
const rawIconCache = new Map() // itemKey -> { mtimeMs, jimp, width, height }
const compositedCache = new Map() // `${itemKey}|${bgBucket}|${sizeBucket}` -> cv.Mat (BGR)
const MAX_COMPOSITED_CACHE = 400

function _median(vals) {
    if (!vals.length) return 0
    const sorted = [...vals].sort((a, b) => a - b)
    const mid = Math.floor(sorted.length / 2)
    return sorted.length % 2 === 0
        ? Math.round((sorted[mid - 1] + sorted[mid]) / 2)
        : sorted[mid]
}

function sampleCornerBgRgb(jimpImg) {
    const w = jimpImg.bitmap.width
    const h = jimpImg.bitmap.height
    const data = jimpImg.bitmap.data
    // Quantized dominant color along border ring (immune to 1 edge hitting grass/digits/rims)
    const buckets = new Map()
    const record = (x, y) => {
        if (x < 0 || x >= w || y < 0 || y >= h) return
        const i = (y * w + x) * 4
        const r = data[i]
        const g = data[i + 1]
        const b = data[i + 2]
        const key = `${r >> 4},${g >> 4},${b >> 4}`
        let entry = buckets.get(key)
        if (!entry) {
            entry = { count: 0, rs: [], gs: [], bs: [] }
            buckets.set(key, entry)
        }
        entry.count++
        entry.rs.push(r)
        entry.gs.push(g)
        entry.bs.push(b)
    }
    const inset = Math.min(2, Math.floor(Math.min(w, h) / 10))
    for (let x = inset; x < w - inset; x += 2) {
        record(x, inset)
        record(x, h - 1 - inset)
    }
    for (let y = inset; y < h - inset; y += 2) {
        record(inset, y)
        record(w - 1 - inset, y)
    }
    let best = null
    for (const entry of buckets.values()) {
        if (!best || entry.count > best.count) best = entry
    }
    if (!best) return { r: 0, g: 0, b: 0 }
    return { r: _median(best.rs), g: _median(best.gs), b: _median(best.bs) }
}

function jimpToBgrMat(jimpImg) {
    const rgba = cv.matFromImageData(jimpImg.bitmap)
    const bgr = new cv.Mat()
    try {
        cv.cvtColor(rgba, bgr, cv.COLOR_RGBA2BGR)
        return bgr
    } finally {
        rgba.delete()
    }
}

function _computeForegroundMeanHsv(jimpImg) {
    const data = jimpImg.bitmap.data
    const len = data.length
    let hSin = 0
    let hCos = 0
    let sSum = 0
    let vSum = 0
    let count = 0
    for (let i = 0; i < len; i += 4) {
        const a = data[i + 3]
        if (a < 120) continue
        const r = data[i] / 255
        const g = data[i + 1] / 255
        const b = data[i + 2] / 255
        const max = Math.max(r, g, b)
        const min = Math.min(r, g, b)
        const d = max - min
        const s = max === 0 ? 0 : d / max
        if (s < 0.22 || max < 0.15) continue
        let h = 0
        if (d > 0) {
            if (max === r) h = ((g - b) / d) % 6
            else if (max === g) h = (b - r) / d + 2
            else h = (r - g) / d + 4
            h *= 60
            if (h < 0) h += 360
        }
        const rad = (h * Math.PI) / 180
        hSin += Math.sin(rad) * s
        hCos += Math.cos(rad) * s
        sSum += s
        vSum += max
        count++
    }
    if (count < 8) return null
    let hDeg = (Math.atan2(hSin, hCos) * 180) / Math.PI
    if (hDeg < 0) hDeg += 360
    return { h: hDeg, s: sSum / count, v: vSum / count, count }
}

function _computeMatchedRegionHsv(cropJimp, rawIconJimp, locX, locY, scale) {
    const tw = Math.max(8, Math.round(rawIconJimp.bitmap.width * scale))
    const th = Math.max(8, Math.round(rawIconJimp.bitmap.height * scale))
    const maskIcon = Math.abs(scale - 1) <= 0.01 ? rawIconJimp : rawIconJimp.clone().resize(tw, th, Jimp.RESIZE_NEAREST_NEIGHBOR)
    const cw = cropJimp.bitmap.width
    const ch = cropJimp.bitmap.height
    const cData = cropJimp.bitmap.data
    const mData = maskIcon.bitmap.data
    let hSin = 0
    let hCos = 0
    let sSum = 0
    let vSum = 0
    let count = 0
    for (let y = 0; y < th; y++) {
        const cy = locY + y
        if (cy < 0 || cy >= ch) continue
        for (let x = 0; x < tw; x++) {
            const cx = locX + x
            if (cx < 0 || cx >= cw) continue
            const ma = mData[(y * tw + x) * 4 + 3]
            if (ma < 180) continue
            const ci = (cy * cw + cx) * 4
            const r = cData[ci] / 255
            const g = cData[ci + 1] / 255
            const b = cData[ci + 2] / 255
            const max = Math.max(r, g, b)
            const min = Math.min(r, g, b)
            const d = max - min
            const s = max === 0 ? 0 : d / max
            if (s < 0.28 || max < 0.18) continue
            let h = 0
            if (d > 0) {
                if (max === r) h = ((g - b) / d) % 6
                else if (max === g) h = (b - r) / d + 2
                else h = (r - g) / d + 4
                h *= 60
                if (h < 0) h += 360
            }
            const rad = (h * Math.PI) / 180
            hSin += Math.sin(rad) * s
            hCos += Math.cos(rad) * s
            sSum += s
            vSum += max
            count++
        }
    }
    if (count < 10) return null
    let hDeg = (Math.atan2(hSin, hCos) * 180) / Math.PI
    if (hDeg < 0) hDeg += 360
    return { h: hDeg, s: sSum / count, v: vSum / count, count }
}

function _hueDiffDeg(h1, h2) {
    const d = Math.abs(h1 - h2) % 360
    return d > 180 ? 360 - d : d
}

function loadCatalog() {
    if (!fs.existsSync(CATALOG_PATH)) return []
    const stat = fs.statSync(CATALOG_PATH)
    if (catalogCache && catalogMtimeMs === stat.mtimeMs) {
        return catalogCache
    }
    const raw = JSON.parse(fs.readFileSync(CATALOG_PATH, 'utf8'))
    catalogCache = Array.isArray(raw.items) ? raw.items : []
    catalogMtimeMs = stat.mtimeMs
    return catalogCache
}

function invalidateIconCache() {
    catalogCache = null
    catalogMtimeMs = 0
    rawIconCache.clear()
    for (const mat of compositedCache.values()) {
        try { mat.delete() } catch (_) {}
    }
    compositedCache.clear()
}

async function _getRawIcon(itemKey) {
    const filePath = path.join(ICONS_DIR, `${itemKey}.png`)
    if (!fs.existsSync(filePath)) return null
    const mtimeMs = fs.statSync(filePath).mtimeMs
    const cached = rawIconCache.get(itemKey)
    if (cached && cached.mtimeMs === mtimeMs) return cached
    const jimp = await Jimp.read(filePath)
    const entry = {
        mtimeMs,
        jimp,
        width: jimp.bitmap.width,
        height: jimp.bitmap.height,
        hsv: _computeForegroundMeanHsv(jimp),
    }
    rawIconCache.set(itemKey, entry)
    return entry
}

function _getCompositedIconMat(itemKey, rawEntry, bgRgb, targetScale) {
    // Quantize bg to reduce cache permutations across slightly noisy backgrounds
    const qr = Math.round(bgRgb.r / 8) * 8
    const qg = Math.round(bgRgb.g / 8) * 8
    const qb = Math.round(bgRgb.b / 8) * 8
    const qScale = Math.round(Math.max(0.28, Math.min(1.6, targetScale)) * 20) / 20
    const cacheKey = `${itemKey}|${qr},${qg},${qb}|${qScale}|${rawEntry.mtimeMs}`

    const cached = compositedCache.get(cacheKey)
    if (cached) {
        compositedCache.delete(cacheKey)
        compositedCache.set(cacheKey, cached)
        return cached
    }

    const src = rawEntry.jimp
    const tw = Math.max(8, Math.round(src.bitmap.width * qScale))
    const th = Math.max(8, Math.round(src.bitmap.height * qScale))
    const work = Math.abs(qScale - 1) <= 0.01 ? src.clone() : src.clone().resize(tw, th, Jimp.RESIZE_BICUBIC)
    const data = work.bitmap.data
    for (let i = 0; i < data.length; i += 4) {
        const a = data[i + 3] / 255
        if (a < 1) {
            data[i] = Math.round(data[i] * a + qr * (1 - a))
            data[i + 1] = Math.round(data[i + 1] * a + qg * (1 - a))
            data[i + 2] = Math.round(data[i + 2] * a + qb * (1 - a))
            data[i + 3] = 255
        }
    }
    const mat = jimpToBgrMat(work)

    if (compositedCache.size >= MAX_COMPOSITED_CACHE) {
        const oldestKey = compositedCache.keys().next().value
        const oldest = compositedCache.get(oldestKey)
        try { oldest && oldest.delete() } catch (_) {}
        compositedCache.delete(oldestKey)
    }
    compositedCache.set(cacheKey, mat)
    return mat
}

async function _saveUnknownIcon(cropJimp, meta = {}) {
    try {
        fs.mkdirSync(UNKNOWN_DIR, { recursive: true })
        const buf = await cropJimp.getBufferAsync(Jimp.MIME_PNG)
        const hash = crypto.createHash('md5').update(buf).digest('hex').slice(0, 12)
        const fileName = `unknown_${hash}.png`
        const filePath = path.join(UNKNOWN_DIR, fileName)
        if (!fs.existsSync(filePath)) {
            await cropJimp.writeAsync(filePath)
            const metaPath = path.join(UNKNOWN_DIR, `unknown_${hash}.json`)
            fs.writeFileSync(metaPath, JSON.stringify({
                file: fileName,
                hash,
                createdAt: new Date().toISOString(),
                ...meta,
            }, null, 2), 'utf8')
        }
        return hash
    } catch (_) {
        return null
    }
}

/**
 * Match a cropped slot icon (Jimp image or PNG Buffer) against the shared icon catalog.
 * Uses border-median background replacement + TM_CCOEFF_NORMED + soft HSV tie/reject check.
 */
async function matchSlotIcon(cropInput, options = {}) {
    const items = loadCatalog()
    const cropJimp = Buffer.isBuffer(cropInput) ? await Jimp.read(cropInput) : cropInput.clone()
    const cw = cropJimp.bitmap.width
    const ch = cropJimp.bitmap.height

    if (!items.length || cw < 12 || ch < 12) {
        const unknownId = await _saveUnknownIcon(cropJimp, { reason: 'empty_catalog_or_tiny_crop' })
        return { itemKey: null, score: 0, secondScore: 0, margin: 0, unknownId }
    }

    const threshold = Number(options.threshold ?? P('trade.iconMatchThreshold') ?? 0.78)
    const minMargin = Number(options.minMargin ?? P('trade.iconMargin') ?? 0.06)
    const bgRgb = options.bgRgb || sampleCornerBgRgb(cropJimp)
    const scales = Array.isArray(options.scales) && options.scales.length > 0
        ? options.scales
        : [0.45, 0.52, 0.60, 0.68, 0.76, 0.84, 0.92, 1.0]

    let srcMat = null
    const candidates = []
    try {
        srcMat = jimpToBgrMat(cropJimp)
        for (const item of items) {
            const raw = await _getRawIcon(item.itemKey)
            if (!raw) continue

            let bestItemScore = -1
            let bestScale = 1
            let bestLoc = null
            for (const s of scales) {
                const tw = Math.round(raw.width * s)
                const th = Math.round(raw.height * s)
                if (tw < 10 || th < 10 || tw > cw || th > ch) continue
                const tpl = _getCompositedIconMat(item.itemKey, raw, bgRgb, s)
                if (tpl.cols > srcMat.cols || tpl.rows > srcMat.rows) continue
                const res = new cv.Mat()
                try {
                    cv.matchTemplate(srcMat, tpl, res, cv.TM_CCOEFF_NORMED)
                    const mm = cv.minMaxLoc(res)
                    if (mm.maxVal > bestItemScore) {
                        bestItemScore = mm.maxVal
                        bestScale = s
                        bestLoc = mm.maxLoc
                    }
                } finally {
                    res.delete()
                }
            }

            // Fallback: fit template tightly to crop if all preset scales were larger than crop
            if (bestItemScore < 0) {
                const fitScale = Math.min((cw - 2) / raw.width, (ch - 2) / raw.height)
                if (fitScale >= 0.35) {
                    const tpl = _getCompositedIconMat(item.itemKey, raw, bgRgb, fitScale)
                    if (tpl.cols <= srcMat.cols && tpl.rows <= srcMat.rows) {
                        const res = new cv.Mat()
                        try {
                            cv.matchTemplate(srcMat, tpl, res, cv.TM_CCOEFF_NORMED)
                            const mm = cv.minMaxLoc(res)
                            bestItemScore = mm.maxVal
                            bestScale = fitScale
                            bestLoc = mm.maxLoc
                        } finally {
                            res.delete()
                        }
                    }
                }
            }

            if (bestItemScore < 0) continue

            // Alpha-masked HSV check inside matched box only (separates same-shape bottles without border noise)
            let adjustedScore = bestItemScore
            let hueDiff = null
            if (bestLoc && bestItemScore >= threshold - 0.15 && raw.hsv && raw.hsv.s >= 0.35) {
                const matchedHsv = _computeMatchedRegionHsv(cropJimp, raw.jimp, bestLoc.x, bestLoc.y, bestScale)
                if (matchedHsv && matchedHsv.s >= 0.35) {
                    hueDiff = _hueDiffDeg(matchedHsv.h, raw.hsv.h)
                    if (hueDiff > 55) {
                        adjustedScore -= Math.min(0.18, (hueDiff - 55) / 280)
                    }
                }
            }

            candidates.push({
                itemKey: item.itemKey,
                category: item.category,
                sellOption: item.sellOption,
                score: Number(bestItemScore.toFixed(4)),
                adjustedScore: Number(adjustedScore.toFixed(4)),
                hueDiff: hueDiff !== null ? Math.round(hueDiff) : null,
                scale: Number(bestScale.toFixed(2)),
            })
        }
    } finally {
        srcMat && srcMat.delete()
    }

    candidates.sort((a, b) => b.adjustedScore - a.adjustedScore)
    const top1 = candidates[0] || null
    const top2 = candidates[1] || null
    const bestScore = top1 ? top1.adjustedScore : 0
    const rawBestScore = top1 ? top1.score : 0
    const secondScore = top2 ? top2.adjustedScore : 0
    const margin = top1 ? Number((bestScore - secondScore).toFixed(4)) : 0

    const highMarginAccepted = Boolean(
        options.allowHighMargin !== false &&
        top1 &&
        (!top2 || (
            (bestScore >= Math.max(0.60, threshold - 0.16) && margin >= 0.25) ||
            (bestScore >= Math.max(0.72, threshold - 0.06) && margin >= 0.20)
        ))
    )
    const accepted = Boolean(
        (top1 && bestScore >= threshold && (!top2 || margin >= minMargin)) ||
        highMarginAccepted
    )
    if (accepted) {
        return {
            itemKey: top1.itemKey,
            category: top1.category,
            sellOption: top1.sellOption,
            score: rawBestScore,
            adjustedScore: bestScore,
            secondScore,
            margin,
            scale: top1.scale,
            hueDiff: top1.hueDiff,
            unknownId: null,
        }
    }

    let unknownId = null
    if (options.saveUnknown !== false) {
        unknownId = await _saveUnknownIcon(cropJimp, {
            source: options.source || 'order',
            bestGuess: top1 ? top1.itemKey : null,
            bestScore: rawBestScore,
            adjustedScore: bestScore,
            secondGuess: top2 ? top2.itemKey : null,
            secondScore,
            margin,
        })
    }
    return {
        itemKey: null,
        bestGuess: top1 ? top1.itemKey : null,
        score: rawBestScore,
        adjustedScore: bestScore,
        secondScore,
        margin,
        unknownId,
    }
}

function getBandoTemplatePath(itemKey) {
    if (!itemKey) return null
    const pcPath = path.resolve(__dirname, `./item/${itemKey}.png`)
    if (fs.existsSync(pcPath)) return pcPath
    const bandoPath = path.join(ICONS_BANDO_DIR, `${itemKey}.png`)
    if (fs.existsSync(bandoPath)) return bandoPath
    return null
}

function listUnknownIcons() {
    if (!fs.existsSync(UNKNOWN_DIR)) return []
    const files = fs.readdirSync(UNKNOWN_DIR).filter((f) => f.endsWith('.png')).sort().reverse()
    return files.map((file) => {
        const metaFile = path.join(UNKNOWN_DIR, file.replace(/\.png$/i, '.json'))
        let meta = {}
        if (fs.existsSync(metaFile)) {
            try { meta = JSON.parse(fs.readFileSync(metaFile, 'utf8')) } catch (_) {}
        }
        return { file, ...meta }
    })
}

async function labelUnknownIcon({ unknownFile, itemKey, category = 'goods', sellOption = 1 }) {
    const safeFile = path.basename(String(unknownFile || ''))
    const safeKey = String(itemKey || '').trim().toLowerCase().replace(/[^a-z0-9_-]/g, '')
    if (!safeFile || !safeFile.endsWith('.png')) throw new Error('Tên file icon không hợp lệ')
    if (!safeKey) throw new Error('itemKey không hợp lệ')
    const srcPath = path.join(UNKNOWN_DIR, safeFile)
    if (!fs.existsSync(srcPath)) throw new Error(`Không tìm thấy file: ${safeFile}`)

    const { stripBackgroundFloodFill, compositeOntoSolid, BANDO_BG } = require('../../../../scripts/import_klickr_icons')
    const raw = await Jimp.read(srcPath)
    const { img: clean, bgMode } = stripBackgroundFloodFill(raw, 'auto')
    fs.mkdirSync(ICONS_DIR, { recursive: true })
    fs.mkdirSync(ICONS_BANDO_DIR, { recursive: true })

    const outName = `${safeKey}.png`
    await clean.writeAsync(path.join(ICONS_DIR, outName))

    const hasPcItem = fs.existsSync(path.resolve(__dirname, `./item/${outName}`))
    let bandoFile = null
    if (!hasPcItem) {
        const bandoImg = compositeOntoSolid(clean, BANDO_BG, 4)
        await bandoImg.writeAsync(path.join(ICONS_BANDO_DIR, outName))
        bandoFile = `icons_bando/${outName}`
    }

    // Update catalog.json
    const existing = fs.existsSync(CATALOG_PATH)
        ? JSON.parse(fs.readFileSync(CATALOG_PATH, 'utf8'))
        : { version: 1, items: [] }
    const items = Array.isArray(existing.items) ? existing.items.filter((x) => x.itemKey !== safeKey) : []
    items.push({
        itemKey: safeKey,
        category,
        sellOption: Number(sellOption) || 0,
        source: 'user-labeled',
        bgStripped: bgMode,
        width: clean.bitmap.width,
        height: clean.bitmap.height,
        file: `icons/${outName}`,
        bandoFile,
    })
    items.sort((a, b) => a.itemKey.localeCompare(b.itemKey))
    fs.writeFileSync(CATALOG_PATH, JSON.stringify({
        ...existing,
        updatedAt: new Date().toISOString(),
        total: items.length,
        items,
    }, null, 2), 'utf8')

    // Cleanup unknown file + metadata
    fs.unlinkSync(srcPath)
    const metaPath = srcPath.replace(/\.png$/i, '.json')
    if (fs.existsSync(metaPath)) fs.unlinkSync(metaPath)

    invalidateIconCache()
    return { itemKey: safeKey, category, sellOption: Number(sellOption) || 0, total: items.length }
}

function deleteUnknownIcon(unknownFile) {
    const safeFile = path.basename(String(unknownFile || ''))
    if (!safeFile || !safeFile.endsWith('.png')) throw new Error('Tên file không hợp lệ')
    const target = path.join(UNKNOWN_DIR, safeFile)
    if (!fs.existsSync(target)) return false
    fs.unlinkSync(target)
    const metaPath = target.replace(/\.png$/i, '.json')
    if (fs.existsSync(metaPath)) fs.unlinkSync(metaPath)
    return true
}

module.exports = {
    ICONS_DIR,
    ICONS_BANDO_DIR,
    CATALOG_PATH,
    UNKNOWN_DIR,
    loadCatalog,
    invalidateIconCache,
    sampleCornerBgRgb,
    matchSlotIcon,
    getBandoTemplatePath,
    listUnknownIcons,
    labelUnknownIcon,
    deleteUnknownIcon,
}
