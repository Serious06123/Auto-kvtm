#!/usr/bin/env node
/**
 * Import 1.0x item icons from local PC item/ and Auto-kvtm-klickr templates_720/
 * into server/src/games/sky-garden/icons/ as tight-cropped transparent PNGs + catalog.json.
 *
 * Also generates brown-bg (#3c1d02) stall picker fallbacks in icons_bando/ only for
 * items not already present in server/src/games/sky-garden/item/.
 *
 * Does NOT decrypt any APK or modify existing item/ or const.js files.
 */
const fs = require('fs')
const path = require('path')
const Jimp = require('jimp')
const {
    ProductTreeKeys,
    ProductKeys,
    ProductMineralKeys,
    OtherKeys,
    SellItemOptions,
} = require('../server/src/games/sky-garden/const')

const ROOT_DIR = path.resolve(__dirname, '..')
const PC_ITEM_DIR = path.join(ROOT_DIR, 'server/src/games/sky-garden/item')
const DEFAULT_KLICKR_DIR = path.resolve('e:/Auto-kvtm-klickr/core/kvtm/src/main/assets/templates_720')
const OUT_ICONS_DIR = path.join(ROOT_DIR, 'server/src/games/sky-garden/icons')
const OUT_BANDO_DIR = path.join(ROOT_DIR, 'server/src/games/sky-garden/icons_bando')

const BANDO_BG = { r: 60, g: 29, b: 2, a: 255 } // Measured #3c1d02 from live warehouse/stall cells
const SKIP_KEYS = new Set(['mit-say-test', 'chuon-chuon-test'])

function isBrownBg(r, g, b, a) {
    if (a < 20) return true
    return b < 45 && g < 85 && r > 40 && r < 145 && r > g + 14 && g >= b
}

function isGreenBg(r, g, b, a) {
    if (a < 20) return true
    return g > r + 14 && g > b + 22 && g < 125 && b < 48 && r < 85
}

function isBgForCorner(r, g, b, a, mode) {
    if (mode === 'green') return isGreenBg(r, g, b, a)
    return isBrownBg(r, g, b, a)
}

function detectBgMode(img, preferredMode = 'auto') {
    if (preferredMode === 'brown' || preferredMode === 'green') return preferredMode
    const w = img.bitmap.width
    const h = img.bitmap.height
    const corners = [
        [0, 0],
        [w - 1, 0],
        [0, h - 1],
        [w - 1, h - 1],
    ]
    let greenHits = 0
    let brownHits = 0
    for (const [x, y] of corners) {
        const i = (y * w + x) * 4
        const r = img.bitmap.data[i]
        const g = img.bitmap.data[i + 1]
        const b = img.bitmap.data[i + 2]
        const a = img.bitmap.data[i + 3]
        if (isGreenBg(r, g, b, a)) greenHits++
        if (isBrownBg(r, g, b, a)) brownHits++
    }
    return greenHits > brownHits ? 'green' : 'brown'
}

/**
 * Flood-fill background from image border pixels and set matched pixels alpha = 0.
 * Preserves interior pixels of the same hue (e.g. leaves, green fruit, brown stems).
 */
function stripBackgroundFloodFill(srcImg, mode = 'auto') {
    const img = srcImg.clone()
    const w = img.bitmap.width
    const h = img.bitmap.height
    const data = img.bitmap.data
    const bgMode = detectBgMode(img, mode)

    const visited = new Uint8Array(w * h)
    const queue = new Int32Array(w * h)
    let head = 0
    let tail = 0

    const pushIfBg = (x, y) => {
        if (x < 0 || x >= w || y < 0 || y >= h) return
        const p = y * w + x
        if (visited[p]) return
        const i = p * 4
        if (isBgForCorner(data[i], data[i + 1], data[i + 2], data[i + 3], bgMode)) {
            visited[p] = 1
            queue[tail++] = p
        }
    }

    for (let x = 0; x < w; x++) {
        pushIfBg(x, 0)
        pushIfBg(x, h - 1)
    }
    for (let y = 1; y < h - 1; y++) {
        pushIfBg(0, y)
        pushIfBg(w - 1, y)
    }

    while (head < tail) {
        const p = queue[head++]
        const i = p * 4
        data[i + 3] = 0
        const x = p % w
        const y = (p - x) / w
        pushIfBg(x + 1, y)
        pushIfBg(x - 1, y)
        pushIfBg(x, y + 1)
        pushIfBg(x, y - 1)
    }

    // Tight crop to opaque bounding box (+1px padding)
    let minX = w
    let minY = h
    let maxX = -1
    let maxY = -1
    for (let y = 0; y < h; y++) {
        for (let x = 0; x < w; x++) {
            const a = data[(y * w + x) * 4 + 3]
            if (a > 24) {
                if (x < minX) minX = x
                if (x > maxX) maxX = x
                if (y < minY) minY = y
                if (y > maxY) maxY = y
            }
        }
    }

    if (maxX >= minX && maxY >= minY) {
        const pad = 1
        const cx = Math.max(0, minX - pad)
        const cy = Math.max(0, minY - pad)
        const cw = Math.min(w - cx, maxX - minX + 1 + pad * 2)
        const ch = Math.min(h - cy, maxY - minY + 1 + pad * 2)
        if (cw >= 8 && ch >= 8) {
            img.crop(cx, cy, cw, ch)
        }
    }

    return { img, bgMode }
}

function compositeOntoSolid(transparentImg, bg = BANDO_BG, pad = 4) {
    const tw = transparentImg.bitmap.width
    const th = transparentImg.bitmap.height
    const outW = tw + pad * 2
    const outH = th + pad * 2
    const bgHex = Jimp.rgbaToInt(bg.r, bg.g, bg.b, bg.a)
    const canvas = new Jimp(outW, outH, bgHex)
    canvas.composite(transparentImg, pad, pad)
    return canvas
}

async function run() {
    const klickrDir = process.argv[2] ? path.resolve(process.argv[2]) : DEFAULT_KLICKR_DIR
    fs.mkdirSync(OUT_ICONS_DIR, { recursive: true })
    fs.mkdirSync(OUT_BANDO_DIR, { recursive: true })

    const entries = new Map() // itemKey -> { itemKey, category, sellOption, source, srcPath, bgMode, hasPcItem }

    const registerPc = (values, category, sellOption) => {
        for (const key of Object.values(values)) {
            if (!key || SKIP_KEYS.has(key)) continue
            if (entries.has(key)) continue // Keep first classification (e.g. p-dua-hau stays tree=0)
            const srcPath = path.join(PC_ITEM_DIR, `${key}.png`)
            if (!fs.existsSync(srcPath)) continue
            entries.set(key, {
                itemKey: key,
                category,
                sellOption,
                source: 'pc-item',
                srcPath,
                bgMode: 'brown',
                hasPcItem: true,
            })
        }
    }

    registerPc(ProductTreeKeys, 'tree', SellItemOptions.tree)
    registerPc(ProductKeys, 'goods', SellItemOptions.goods)
    registerPc(ProductMineralKeys, 'mineral', SellItemOptions.mineral)
    registerPc(OtherKeys, 'other', SellItemOptions.other)

    let klickrAdded = 0
    let klickrMissingWarn = false
    if (fs.existsSync(klickrDir)) {
        const files = fs.readdirSync(klickrDir)
            .filter((f) => f.startsWith('prod_') && f.endsWith('.png'))
            .sort()

        for (const file of files) {
            const itemKey = file.slice('prod_'.length, -'.png'.length)
            if (!itemKey || SKIP_KEYS.has(itemKey)) continue
            if (entries.has(itemKey)) continue // Prefer PC item/ crop when both exist
            const hasPcItem = fs.existsSync(path.join(PC_ITEM_DIR, `${itemKey}.png`))
            entries.set(itemKey, {
                itemKey,
                category: 'goods',
                sellOption: SellItemOptions.goods,
                source: 'klickr-prod',
                srcPath: path.join(klickrDir, file),
                bgMode: 'green',
                hasPcItem,
            })
            klickrAdded++
        }
    } else {
        klickrMissingWarn = true
        console.warn(`[import_klickr_icons] Klickr directory not found: ${klickrDir}`)
    }

    const catalog = []
    let bandoGenerated = 0
    for (const meta of Array.from(entries.values()).sort((a, b) => a.itemKey.localeCompare(b.itemKey))) {
        const raw = await Jimp.read(meta.srcPath)
        const { img: clean, bgMode } = stripBackgroundFloodFill(raw, meta.bgMode)
        const outName = `${meta.itemKey}.png`
        const outPath = path.join(OUT_ICONS_DIR, outName)
        await clean.writeAsync(outPath)

        let bandoFile = null
        if (!meta.hasPcItem) {
            const bandoImg = compositeOntoSolid(clean, BANDO_BG, 4)
            const bandoOut = path.join(OUT_BANDO_DIR, outName)
            await bandoImg.writeAsync(bandoOut)
            bandoFile = `icons_bando/${outName}`
            bandoGenerated++
        }

        catalog.push({
            itemKey: meta.itemKey,
            category: meta.category,
            sellOption: meta.sellOption,
            source: meta.source,
            bgStripped: bgMode,
            width: clean.bitmap.width,
            height: clean.bitmap.height,
            file: `icons/${outName}`,
            bandoFile,
        })
    }

    const catalogPath = path.join(OUT_ICONS_DIR, 'catalog.json')
    fs.writeFileSync(catalogPath, JSON.stringify({
        version: 1,
        generatedAt: new Date().toISOString(),
        total: catalog.length,
        sources: {
            pcItemDir: 'server/src/games/sky-garden/item',
            klickrDir: fs.existsSync(klickrDir) ? klickrDir : null,
        },
        items: catalog,
    }, null, 2), 'utf8')

    const byCat = catalog.reduce((acc, it) => {
        acc[it.category] = (acc[it.category] || 0) + 1
        return acc
    }, {})

    console.log(`[import_klickr_icons] Exported ${catalog.length} icons -> ${OUT_ICONS_DIR}`)
    console.log(`[import_klickr_icons] Breakdown:`, byCat, `| klickr added: ${klickrAdded} | bando fallbacks: ${bandoGenerated}`)
    if (klickrMissingWarn) {
        process.exitCode = 1
    }
}

if (require.main === module) {
    run().catch((err) => {
        console.error('[import_klickr_icons] Error:', err)
        process.exit(1)
    })
}

module.exports = {
    stripBackgroundFloodFill,
    compositeOntoSolid,
    isBrownBg,
    isGreenBg,
    BANDO_BG,
}
