const fs = require('fs')
const path = require('path')
const multer = require('multer')
const Jimp = require('jimp')
const { cv } = require('opencv-wasm')
const { invalidateTemplateCache, testMatchCoordinates, LAUNCHER_KEYS } = require('../engine/image')
const { createGeometry } = require('../engine/geometry')
const { ADBHelper, isValidDeviceId, sanitizeDeviceId } = require('../engine/adb')
const { readJsonSafe, writeJsonAtomic } = require('../services/data')

const getConstFilePath = () => path.resolve(__dirname, '../games/sky-garden/const.js')
const getItemFolderPath = () => path.resolve(__dirname, '../games/sky-garden/item')
const getItem1000FolderPath = () => path.resolve(__dirname, '../games/sky-garden/item_1000')

const storage = multer.diskStorage({
    destination: function (req, file, cb) {
        cb(null, getItemFolderPath())
    },
    filename: function (req, file, cb) {
        cb(null, 'temp_edit_' + Date.now() + path.extname(file.originalname))
    }
})
const upload = multer({ storage: storage })

const keyTypes = [
    'ItemKeys',
    'TreeKeys',
    'BugKeys',
    'ProductKeys',
    'ProductTreeKeys',
    'ProductMineralKeys',
    'OtherKeys',
    'EventKeys',
    'AchievementKeys',
]

const isSafeFileBase = (name) => typeof name === 'string' && /^[a-zA-Z0-9._-]+$/.test(name) && name !== '.' && name !== '..'

const resolveItemPng = (name) => {
    if (!isSafeFileBase(name)) return null
    const folder = getItemFolderPath()
    const resolved = path.resolve(folder, `${name}.png`)
    if (!resolved.startsWith(folder + path.sep)) return null
    return resolved
}

const resolveItem1000Png = (name) => {
    if (!isSafeFileBase(name)) return null
    const folder = getItem1000FolderPath()
    const resolved = path.resolve(folder, `${name}.png`)
    if (!resolved.startsWith(folder + path.sep)) return null
    return resolved
}

function getImages(req, res) {
    try {
        const resolvedPath = require.resolve('../games/sky-garden/const')
        delete require.cache[resolvedPath]
        const constants = require('../games/sky-garden/const')
        const list = []
        const itemFolder = getItemFolderPath()

        for (const type of keyTypes) {
            const obj = constants[type]
            if (obj) {
                for (const [keyName, value] of Object.entries(obj)) {
                    const filename = `${value}.png`
                    const hasImage = fs.existsSync(path.resolve(itemFolder, filename))
                    list.push({ keyType: type, keyName, value, hasImage })
                }
            }
        }
        res.json(list)
    } catch (err) {
        res.status(500).json({ error: err.message })
    }
}

function viewImage(req, res) {
    const { name } = req.query
    if (!name) return res.status(400).send('Name parameter is required')

    const imagePath = resolveItemPng(name)
    if (!imagePath) return res.status(400).send('Invalid image name')
    if (fs.existsSync(imagePath)) {
        res.sendFile(imagePath)
    } else {
        res.status(404).send('Image file not found')
    }
}

function deleteImage(req, res) {
    const { keyType, keyName, value } = req.body
    if (!keyType || !keyName || !keyTypes.includes(keyType)) {
        return res.status(400).json({ error: 'Valid keyType and keyName are required' })
    }
    if (value && !resolveItemPng(value)) {
        return res.status(400).json({ error: 'Invalid image value' })
    }

    try {
        const customConstPath = path.resolve(__dirname, '../../../data/custom_const.json')
        let deletedFromCustom = false
        if (fs.existsSync(customConstPath)) {
            const customData = JSON.parse(fs.readFileSync(customConstPath, 'utf8'))
            if (customData[keyType] && customData[keyType][keyName] !== undefined) {
                delete customData[keyType][keyName]
                fs.writeFileSync(customConstPath, JSON.stringify(customData, null, 4), 'utf8')
                deletedFromCustom = true
            }
        }

        // If it wasn't in custom, it might be in const.js
        if (!deletedFromCustom) {
            const constFilePath = getConstFilePath()
            let content = fs.readFileSync(constFilePath, 'utf8')
            const safeKeyName = /^[a-zA-Z_$][a-zA-Z0-9_$]*$/.test(keyName) ? keyName : `'${keyName}'`
            const regex = new RegExp(`const\\s+${keyType}\\s*=\\s*{([\\s\\S]*?)}`, 'm')
            const match = content.match(regex)
            if (match) {
                const fullBlock = match[0]
                const escapedKey = safeKeyName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
                const keyRegex = new RegExp(`^\\s*${escapedKey}\\s*:\\s*['"].*?['"],?\\r?\\n?`, 'm')
                if (keyRegex.test(fullBlock)) {
                    const newBlock = fullBlock.replace(keyRegex, '')
                    content = content.replace(fullBlock, newBlock)
                    fs.writeFileSync(constFilePath, content, 'utf8')
                }
            }
        }

        delete require.cache[require.resolve('../games/sky-garden/const')]

        if (value) {
            const imagePath = resolveItemPng(value)
            if (imagePath && fs.existsSync(imagePath)) {
                fs.unlinkSync(imagePath)
                invalidateTemplateCache(imagePath)
            }
            const legacyPath = resolveItem1000Png(value)
            if (legacyPath && fs.existsSync(legacyPath)) {
                fs.unlinkSync(legacyPath)
            }
        }

        return res.json({ message: 'Deleted successfully' })
    } catch (err) {
        res.status(500).json({ error: err.message })
    }
}

function updateImage(req, res) {
    const uploadMiddleware = upload.single('file')

    uploadMiddleware(req, res, function (err) {
        if (err instanceof multer.MulterError) {
            return res.status(500).json({ error: err.message })
        } else if (err) {
            return res.status(500).json({ error: err.message })
        }

        const { keyType, oldKeyName, newKeyName, oldValue, newValue } = req.body
        if (!keyType || !oldKeyName || !newKeyName || !oldValue || !newValue) {
            if (req.file && fs.existsSync(req.file.path)) fs.unlinkSync(req.file.path)
            return res.status(400).json({ error: 'Missing required parameters' })
        }
        if (
            !keyTypes.includes(keyType) ||
            !resolveItemPng(oldValue) ||
            !resolveItemPng(newValue) ||
            /['"\r\n\\]/.test(newKeyName) ||
            /['"\r\n\\]/.test(newValue)
        ) {
            if (req.file && fs.existsSync(req.file.path)) fs.unlinkSync(req.file.path)
            return res.status(400).json({ error: 'Invalid keyType, keyName, or value' })
        }

        try {
            const customConstPath = path.resolve(__dirname, '../../../data/custom_const.json')
            let updatedInCustom = false

            if (fs.existsSync(customConstPath)) {
                const customData = JSON.parse(fs.readFileSync(customConstPath, 'utf8'))
                if (customData[keyType] && customData[keyType][oldKeyName] !== undefined) {
                    if (oldKeyName !== newKeyName) {
                        delete customData[keyType][oldKeyName]
                    }
                    customData[keyType][newKeyName] = newValue
                    fs.writeFileSync(customConstPath, JSON.stringify(customData, null, 4), 'utf8')
                    updatedInCustom = true
                }
            }

            if (!updatedInCustom) {
                // If it is not in custom, it might be in const.js. We modify const.js.
                const constFilePath = getConstFilePath()
                let content = fs.readFileSync(constFilePath, 'utf8')
                const safeOldKey = /^[a-zA-Z_$][a-zA-Z0-9_$]*$/.test(oldKeyName) ? oldKeyName : `'${oldKeyName}'`
                const safeNewKey = /^[a-zA-Z_$][a-zA-Z0-9_$]*$/.test(newKeyName) ? newKeyName : `'${newKeyName}'`
                const regex = new RegExp(`const\\s+${keyType}\\s*=\\s*{([\\s\\S]*?)}`, 'm')
                const match = content.match(regex)

                if (match) {
                    const fullBlock = match[0]
                    const escapedOldKey = safeOldKey.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
                    const keyRegex = new RegExp(`^\\s*${escapedOldKey}\\s*:\\s*['"].*?['"],?`, 'm')

                    if (keyRegex.test(fullBlock)) {
                        const newEntry = `    ${safeNewKey}: '${newValue}',`
                        const newBlock = fullBlock.replace(keyRegex, newEntry)
                        content = content.replace(fullBlock, newBlock)
                        fs.writeFileSync(constFilePath, content, 'utf8')
                    }
                }
            }

            delete require.cache[require.resolve('../games/sky-garden/const')]

            const oldImagePath = resolveItemPng(oldValue)
            const newImagePath = resolveItemPng(newValue)
            const oldLegacyPath = resolveItem1000Png(oldValue)
            const newLegacyPath = resolveItem1000Png(newValue)

            if (req.file) {
                Jimp.read(req.file.path)
                    .then(image => {
                        return image.writeAsync(newImagePath).then(() => {
                            if (fs.existsSync(req.file.path)) fs.unlinkSync(req.file.path)
                            if (oldValue !== newValue && fs.existsSync(oldImagePath)) {
                                fs.unlinkSync(oldImagePath)
                            }
                            // Remove stale legacy 1000x1000 copy so newly uploaded template is used everywhere
                            if (oldLegacyPath && fs.existsSync(oldLegacyPath)) fs.unlinkSync(oldLegacyPath)
                            if (newLegacyPath && fs.existsSync(newLegacyPath)) fs.unlinkSync(newLegacyPath)
                            invalidateTemplateCache(oldImagePath)
                            invalidateTemplateCache(newImagePath)
                            return res.json({ message: 'Updated and uploaded successfully' })
                        })
                    })
                    .catch(transcodeError => {
                        if (fs.existsSync(req.file.path)) fs.unlinkSync(req.file.path)
                        return res.status(500).json({ error: 'Failed to convert image to PNG format: ' + transcodeError.message })
                    })
            } else {
                if (oldValue !== newValue && fs.existsSync(oldImagePath)) {
                    fs.renameSync(oldImagePath, newImagePath)
                    if (oldLegacyPath && fs.existsSync(oldLegacyPath)) {
                        fs.renameSync(oldLegacyPath, newLegacyPath)
                    }
                    invalidateTemplateCache(oldImagePath)
                    invalidateTemplateCache(newImagePath)
                }
                return res.json({ message: 'Updated successfully' })
            }
        } catch (err) {
            if (req.file && fs.existsSync(req.file.path)) fs.unlinkSync(req.file.path)
            res.status(500).json({ error: err.message })
        }
    })
}

async function getDeviceScreenBuffer(deviceId, useLastCapture = true) {
    const screenDir = path.resolve(__dirname, '../../screen')
    if (!fs.existsSync(screenDir)) {
        fs.mkdirSync(screenDir, { recursive: true })
    }
    const filePath = path.resolve(screenDir, `${sanitizeDeviceId(deviceId)}.png`)
    if (!useLastCapture || !fs.existsSync(filePath)) {
        await ADBHelper.screenCap(deviceId, filePath)
    }
    return fs.readFileSync(filePath)
}

async function cropSaveImage(req, res) {
    try {
        const { deviceId, keyType, keyName, value, crop, useLastCapture = true } = req.body || {}
        if (!isValidDeviceId(deviceId)) {
            return res.status(400).json({ error: 'Invalid deviceId' })
        }
        if (!keyType || !keyTypes.includes(keyType) || !keyName || !value) {
            return res.status(400).json({ error: 'keyType, keyName and value are required' })
        }
        if (/['"\r\n\\]/.test(keyName) || /['"\r\n\\]/.test(value)) {
            return res.status(400).json({ error: 'Invalid characters in keyName or value' })
        }
        const finalPath = resolveItemPng(value)
        if (!finalPath) {
            return res.status(400).json({ error: 'Invalid image value' })
        }
        if (
            !crop ||
            typeof crop.x !== 'number' ||
            typeof crop.y !== 'number' ||
            typeof crop.w !== 'number' ||
            typeof crop.h !== 'number' ||
            crop.w <= 0 ||
            crop.h <= 0
        ) {
            return res.status(400).json({ error: 'Invalid crop region' })
        }

        const itemFolder = getItemFolderPath()
        if (!fs.existsSync(itemFolder)) {
            fs.mkdirSync(itemFolder, { recursive: true })
        }

        const screenBuf = await getDeviceScreenBuffer(deviceId, useLastCapture !== false)
        const image = await Jimp.read(screenBuf)
        const imgW = image.bitmap.width
        const imgH = image.bitmap.height
        const geometry = createGeometry(imgW, imgH)

        const rawX = Math.max(0, Math.min(imgW - 1, Math.round((crop.x / 100) * imgW)))
        const rawY = Math.max(0, Math.min(imgH - 1, Math.round((crop.y / 100) * imgH)))
        const rawW = Math.max(1, Math.min(imgW - rawX, Math.round((crop.w / 100) * imgW)))
        const rawH = Math.max(1, Math.min(imgH - rawY, Math.round((crop.h / 100) * imgH)))

        image.crop(rawX, rawY, rawW, rawH)

        // Chuẩn hóa ảnh cắt về tỷ lệ chuẩn 1.0x (1280x600 design; riêng Launcher theo shortEdge/720)
        const isLauncher = LAUNCHER_KEYS.has(String(value).toLowerCase())
        const sourceScale = isLauncher ? geometry.launcherScale : geometry.renderScale
        const normFactor = sourceScale > 0 ? 1 / sourceScale : 1
        const outW = Math.max(8, Math.round(rawW * normFactor))
        const outH = Math.max(8, Math.round(rawH * normFactor))

        if (Math.abs(outW - rawW) >= 1 || Math.abs(outH - rawH) >= 1) {
            let srcMat = null
            let dstMat = null
            try {
                srcMat = cv.matFromImageData(image.bitmap)
                dstMat = new cv.Mat()
                const interp = normFactor < 1 ? cv.INTER_AREA : (cv.INTER_LANCZOS4 ?? cv.INTER_CUBIC)
                cv.resize(srcMat, dstMat, new cv.Size(outW, outH), 0, 0, interp)
                const normalized = new Jimp({ data: Buffer.from(dstMat.data), width: outW, height: outH })
                await normalized.writeAsync(finalPath)
            } finally {
                srcMat && srcMat.delete()
                dstMat && dstMat.delete()
            }
        } else {
            await image.writeAsync(finalPath)
        }
        // Đồng bộ bộ ảnh mẫu 1000x1000 (item_1000/):
        // - Nếu cắt trên màn 1:1 (1000x1000): lưu bản chuẩn 1000x1000 vào item_1000/ để nhận diện sắc nét 1:1 không bị resize 2 lần.
        // - Nếu cắt trên màn khác (16:9 / 4:3 / 20:9): xóa bản cũ trong item_1000/ để chế độ 1000x1000 dùng bản mới nhất từ item/.
        const legacyPath = resolveItem1000Png(value)
        if (legacyPath) {
            if (geometry.isSquare1to1) {
                const legacyDir = getItem1000FolderPath()
                if (!fs.existsSync(legacyDir)) fs.mkdirSync(legacyDir, { recursive: true })
                const sqNorm = geometry.squareScale > 0 ? 1 / geometry.squareScale : 1
                const legW = Math.max(4, Math.round(rawW * sqNorm))
                const legH = Math.max(4, Math.round(rawH * sqNorm))
                if (Math.abs(legW - rawW) >= 1 || Math.abs(legH - rawH) >= 1) {
                    const legacyScaled = image.clone().resize(legW, legH)
                    await legacyScaled.writeAsync(legacyPath)
                } else {
                    await image.writeAsync(legacyPath)
                }
            } else if (fs.existsSync(legacyPath)) {
                fs.unlinkSync(legacyPath)
            }
        }
        invalidateTemplateCache(finalPath)

        const customConstPath = path.resolve(__dirname, '../../../data/custom_const.json')
        const customData = readJsonSafe(customConstPath, {})
        if (!customData[keyType]) customData[keyType] = {}
        customData[keyType][keyName] = value
        writeJsonAtomic(customConstPath, customData, true)

        delete require.cache[require.resolve('../games/sky-garden/const')]

        res.json({
            success: true,
            filename: `${value}.png`,
            size: { w: outW, h: outH },
            rawSize: { w: rawW, h: rawH },
            renderScale: Math.round(sourceScale * 1000) / 1000,
        })
    } catch (err) {
        res.status(500).json({ error: err.message })
    }
}

async function testMatchImage(req, res) {
    try {
        const { deviceId, value, findPosition = null, rate = null, useLastCapture = true } = req.body || {}
        if (!isValidDeviceId(deviceId)) {
            return res.status(400).json({ error: 'Invalid deviceId' })
        }
        const imagePath = resolveItemPng(value)
        if (!imagePath || !fs.existsSync(imagePath)) {
            return res.status(404).json({ error: 'Template image not found' })
        }

        const screenBuf = await getDeviceScreenBuffer(deviceId, useLastCapture !== false)
        const parsedRate = rate !== null && rate !== undefined && rate !== '' ? Number(rate) : null
        const result = await testMatchCoordinates(screenBuf, imagePath, findPosition || null, parsedRate)
        res.json({ success: true, ...result })
    } catch (err) {
        res.status(500).json({ error: err.message })
    }
}

module.exports = {
    getImages,
    viewImage,
    deleteImage,
    updateImage,
    cropSaveImage,
    testMatchImage,
}
