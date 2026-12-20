const http = require('http')
const Jimp = require('jimp')
const { P } = require('../../services/params')
const { matchSlotIcon } = require('./itemMatcher')

/**
 * Check whether a cropped qty region contains red shortage digits (have < need).
 * KVTM renders short quantities in bright red (~R>190, G<75, B<75) and ready in bright green.
 */
function hasRedShortagePixels(cropJimp, minPixels = 6) {
    const data = cropJimp.bitmap.data
    let redCount = 0
    for (let i = 0; i < data.length; i += 4) {
        const r = data[i]
        const g = data[i + 1]
        const b = data[i + 2]
        if (r >= 185 && g <= 75 && b <= 75 && r - g >= 115) {
            redCount++
            if (redCount >= minPixels) return true
        }
    }
    return false
}

/**
 * Check whether a qty crop contains bright green ready digits (have >= need).
 */
function hasGreenReadyPixels(cropJimp, minPixels = 8) {
    const data = cropJimp.bitmap.data
    let greenCount = 0
    for (let i = 0; i < data.length; i += 4) {
        const r = data[i]
        const g = data[i + 1]
        const b = data[i + 2]
        if (g >= 155 && r <= 120 && b <= 90 && g - r >= 45) {
            greenCount++
            if (greenCount >= minPixels) return true
        }
    }
    return false
}

/**
 * Parse OCR text of "have/need" into { have, need, missing }.
 * Handles common OCR quirks: spaces around '/', merged slash '014' or '112' (only when unambiguous).
 */
function parseHaveNeed(rawText) {
    if (rawText === null || rawText === undefined) return null
    const cleaned = String(rawText).replace(/[^0-9/]/g, '').trim()
    if (!cleaned) return null

    if (cleaned.includes('/')) {
        const parts = cleaned.split('/').filter((p) => p !== '')
        if (parts.length !== 2) return null
        const have = parseInt(parts[0], 10)
        const need = parseInt(parts[1], 10)
        if (!Number.isFinite(have) || !Number.isFinite(need) || need <= 0 || need > 500 || have < 0) {
            return null
        }
        return { have, need, missing: Math.max(0, need - have) }
    }

    // Careful fallback when EasyOCR merges '/' into '1' (e.g. "0/4" -> "014", "1/2" -> "112", "5/8" -> "518")
    if (/^\d1\d{1,2}$/.test(cleaned)) {
        const have = parseInt(cleaned[0], 10)
        const need = parseInt(cleaned.slice(2), 10)
        if (Number.isFinite(have) && Number.isFinite(need) && need > 0 && need <= 99 && have < need) {
            return { have, need, missing: need - have, inferredSlash: true }
        }
    }

    return null
}

function splitStacks(totalQty, maxPerStack = 10) {
    const cap = Math.max(1, Math.round(maxPerStack))
    let rem = Math.max(0, Math.round(Number(totalQty) || 0))
    const stacks = []
    while (rem > 0) {
        const take = Math.min(cap, rem)
        stacks.push(take)
        rem -= take
    }
    return stacks
}

async function defaultOcrBatchCaller(imageBase64, crops, options = {}) {
    const timeoutMs = Number(options.timeoutMs ?? P('ocr.requestTimeout') ?? 20000)
    const port = Number(options.port || 5000)
    return new Promise((resolve, reject) => {
        const payload = JSON.stringify({
            image_base64: imageBase64,
            crops,
            allowlist: '0123456789/',
            upscale_min_h: options.upscaleMinH || 48,
        })
        const req = http.request(
            {
                hostname: '127.0.0.1',
                port,
                path: '/ocr_batch',
                method: 'POST',
                headers: {
                    'Content-Type': 'application/json',
                    'Content-Length': Buffer.byteLength(payload),
                },
                timeout: timeoutMs,
            },
            (res) => {
                let body = ''
                res.on('data', (chunk) => { body += chunk })
                res.on('end', () => {
                    try {
                        const data = JSON.parse(body)
                        if (data && data.success) resolve(data.results || {})
                        else reject(new Error((data && data.error) || 'OCR batch failed'))
                    } catch (err) {
                        reject(err)
                    }
                })
            }
        )
        req.on('error', reject)
        req.on('timeout', () => {
            req.destroy()
            reject(new Error('OCR batch timeout'))
        })
        req.write(payload)
        req.end()
    })
}

function _clampCrop(img, rect) {
    const w = img.bitmap.width
    const h = img.bitmap.height
    const x = Math.max(0, Math.min(w - 1, Math.round(rect.x)))
    const y = Math.max(0, Math.min(h - 1, Math.round(rect.y)))
    const cw = Math.max(1, Math.min(w - x, Math.round(rect.w)))
    const ch = Math.max(1, Math.min(h - y, Math.round(rect.h)))
    return { x, y, w: cw, h: ch }
}

/**
 * Analyze order slots (Truck 6 slots, Airship 8 slots, Owl dynamic slots).
 * Skips OCR and icon matching for green/ready slots (0ms).
 * Aggregates duplicate missing items across slots and splits quantities into <=10 stacks.
 */
async function analyzeOrderSlots(screenshotInput, slotSpecs, options = {}) {
    const buf = Buffer.isBuffer(screenshotInput)
        ? screenshotInput
        : Buffer.from(String(screenshotInput || ''), 'base64')
    const img = await Jimp.read(buf)
    const imageBase64 = buf.toString('base64')

    const readySlots = []
    const redSlots = []
    const emptySlots = []

    for (const spec of slotSpecs) {
        const qtyRect = _clampCrop(img, spec.qtyRect)
        const qtyCrop = img.clone().crop(qtyRect.x, qtyRect.y, qtyRect.w, qtyRect.h)
        if (hasRedShortagePixels(qtyCrop, options.minRedPixels ?? 6)) {
            redSlots.push({ spec, qtyRect })
        } else if (hasGreenReadyPixels(qtyCrop, options.minGreenPixels ?? 8)) {
            readySlots.push(spec.index)
        } else {
            emptySlots.push(spec.index)
        }
    }

    if (redSlots.length === 0) {
        return {
            readySlots,
            emptySlots,
            missingItems: [],
            unknownSlots: [],
            errorSlots: [],
            rawSlots: [],
        }
    }

    const ocrCaller = typeof options.ocrBatchFn === 'function' ? options.ocrBatchFn : defaultOcrBatchCaller
    const ocrCrops = redSlots.map(({ spec, qtyRect }) => ({
        id: String(spec.index),
        x: qtyRect.x,
        y: qtyRect.y,
        w: qtyRect.w,
        h: qtyRect.h,
    }))

    let ocrMap = {}
    let ocrFailed = false
    try {
        ocrMap = (await ocrCaller(imageBase64, ocrCrops, options)) || {}
    } catch (err) {
        ocrFailed = true
    }

    const matcherFn = typeof options.matchIconFn === 'function' ? options.matchIconFn : matchSlotIcon
    const unknownSlots = []
    const errorSlots = []
    const rawSlots = []
    const grouped = new Map() // itemKey -> { itemKey, option, category, totalMissing, slots: [] }

    for (const { spec } of redSlots) {
        const rawText = ocrMap[String(spec.index)] ?? ''
        const parsed = ocrFailed ? null : parseHaveNeed(rawText)
        if (!parsed || parsed.missing <= 0) {
            errorSlots.push({
                index: spec.index,
                rawText,
                reason: ocrFailed ? 'ocr_failed' : 'parse_error',
            })
            continue
        }

        const iconRect = _clampCrop(img, spec.iconRect)
        const iconCrop = img.clone().crop(iconRect.x, iconRect.y, iconRect.w, iconRect.h)
        const match = await matcherFn(iconCrop, {
            scales: options.scales || spec.scales,
            threshold: options.iconThreshold,
            minMargin: options.iconMargin,
            saveUnknown: options.saveUnknown !== false,
            source: options.source || 'order',
        })

        const slotInfo = {
            index: spec.index,
            itemKey: match.itemKey,
            option: match.sellOption,
            category: match.category,
            have: parsed.have,
            need: parsed.need,
            missing: parsed.missing,
            score: match.score,
            margin: match.margin,
            rawText,
            unknownId: match.unknownId || null,
        }
        rawSlots.push(slotInfo)

        if (!match.itemKey) {
            unknownSlots.push(slotInfo)
            continue
        }

        let agg = grouped.get(match.itemKey)
        if (!agg) {
            agg = {
                itemKey: match.itemKey,
                option: match.sellOption ?? 1,
                category: match.category || 'goods',
                have: parsed.have,
                totalNeed: 0,
                totalMissing: 0,
                slots: [],
            }
            grouped.set(match.itemKey, agg)
        }
        // KVTM displays the SAME shared warehouse stock `have` on duplicate slots:
        // e.g. two slots "3/4" + "3/4" need 4+4=8 total and only have 3 -> missing 8-3=5 (NOT (4-3)+(4-3)=2!)
        agg.have = Math.min(agg.have, parsed.have)
        agg.totalNeed += parsed.need
        agg.slots.push(spec.index)
    }

    const missingItems = Array.from(grouped.values()).map((entry) => {
        const totalMissing = Math.max(0, entry.totalNeed - entry.have)
        return {
            itemKey: entry.itemKey,
            option: entry.option,
            category: entry.category,
            totalMissing,
            slots: entry.slots,
            stacks: splitStacks(totalMissing, 10),
        }
    }).filter((entry) => entry.totalMissing > 0)

    return {
        readySlots,
        emptySlots,
        missingItems,
        unknownSlots,
        errorSlots,
        rawSlots,
    }
}

/**
 * Dynamically detect Owl order item slots inside the left detail panel by clustering
 * bright red/green digit blobs (handles 1, 2, 3, 4, or 5 centered items at any resolution).
 */
async function detectOwlDynamicSlots(screenshotInput, detailAreaRect, scale = 1.0, options = {}) {
    const buf = Buffer.isBuffer(screenshotInput)
        ? screenshotInput
        : Buffer.from(String(screenshotInput || ''), 'base64')
    const img = await Jimp.read(buf)
    const area = _clampCrop(img, detailAreaRect)
    const w = img.bitmap.width
    const h = img.bitmap.height
    const data = img.bitmap.data
    const onlyRed = Boolean(options.onlyRed)

    // Digits in KVTM Owl panel have a crisp dark/black outline touching bright red/green fill,
    // which cleanly rejects red apples, red roses, and green melons.
    const maxDarkLuma = Number(options.maxDarkLuma ?? 0)
    const hasDarkNeighbor = (x, y) => {
        for (let oy = -2; oy <= 2; oy++) {
            const ny = y + oy
            if (ny < 0 || ny >= h) continue
            for (let ox = -2; ox <= 2; ox++) {
                const nx = x + ox
                if (nx < 0 || nx >= w) continue
                const ni = (ny * w + nx) * 4
                const nr = data[ni]
                const ng = data[ni + 1]
                const nb = data[ni + 2]
                if (maxDarkLuma > 0) {
                    if (0.299 * nr + 0.587 * ng + 0.114 * nb < maxDarkLuma) return true
                } else if (nr < 55 && ng < 55 && nb < 55) {
                    return true
                }
            }
        }
        return false
    }

    const isOutlinedDigitPx = (x, y) => {
        const i = (y * w + x) * 4
        const r = data[i]
        const g = data[i + 1]
        const b = data[i + 2]
        const isRed = r >= 185 && g <= 75 && b <= 75 && r - g >= 115
        const isGreen = !onlyRed && g >= 155 && r <= 120 && b <= 90 && g - r >= 45
        if (!isRed && !isGreen) return false
        return hasDarkNeighbor(x, y)
    }

    const rowCounts = new Array(area.h).fill(0)
    for (let dy = 0; dy < area.h; dy++) {
        const y = area.y + dy
        for (let dx = 0; dx < area.w; dx++) {
            if (isOutlinedDigitPx(area.x + dx, y)) rowCounts[dy]++
        }
    }

    const yBands = []
    let yStart = -1
    const minRowPx = Math.max(4, Math.round(6 * scale))
    const minBandH = Math.max(8, Math.round(10 * scale))
    const maxBandH = Math.max(20, Math.round((options.maxBandH || 26) * scale))
    for (let dy = 0; dy < area.h; dy++) {
        if (rowCounts[dy] >= minRowPx && yStart === -1) yStart = dy
        else if (rowCounts[dy] < minRowPx && yStart !== -1) {
            const bh = dy - yStart
            if (bh >= minBandH && bh <= maxBandH) {
                yBands.push([area.y + yStart, area.y + dy - 1])
            }
            yStart = -1
        }
    }
    if (yStart !== -1) {
        const bh = area.h - yStart
        if (bh >= minBandH && bh <= maxBandH) {
            yBands.push([area.y + yStart, area.y + area.h - 1])
        }
    }

    const slots = []
    const gapLimit = Math.max(8, Math.round(14 * scale))
    const padX = Math.max(4, Math.round(6 * scale))
    const padY = Math.max(3, Math.round(4 * scale))
    const iconW = Math.round((options.iconW || 74) * scale)
    const iconH = Math.round((options.iconH || 64) * scale)
    const iconGapY = Math.round((options.iconGapY ?? 2) * scale)
    const tapOffsetY = options.tapOffsetY !== undefined ? Math.round(options.tapOffsetY * scale) : -Math.round(iconH / 2)
    const slotScales = Array.isArray(options.scales) && options.scales.length > 0 ? options.scales : undefined

    for (const [y0, y1] of yBands) {
        const colHits = new Array(area.w).fill(false)
        for (let dx = 0; dx < area.w; dx++) {
            const x = area.x + dx
            for (let y = y0; y <= y1; y++) {
                if (isOutlinedDigitPx(x, y)) {
                    colHits[dx] = true
                    break
                }
            }
        }
        const clusters = []
        let cs = -1
        let lastTrue = -1
        for (let dx = 0; dx < area.w; dx++) {
            if (colHits[dx]) {
                if (cs === -1) cs = dx
                lastTrue = dx
            } else if (cs !== -1 && dx - lastTrue > gapLimit) {
                if (lastTrue - cs >= Math.max(12, Math.round(18 * scale))) {
                    clusters.push([area.x + cs, area.x + lastTrue])
                }
                cs = -1
            }
        }
        if (cs !== -1 && lastTrue - cs >= Math.max(12, Math.round(18 * scale))) {
            clusters.push([area.x + cs, area.x + lastTrue])
        }

        for (const [x0, x1] of clusters) {
            const cx = Math.round((x0 + x1) / 2)
            slots.push({
                index: slots.length,
                tap: { x: cx, y: Math.max(0, y0 + tapOffsetY) },
                qtyRect: {
                    x: Math.max(0, x0 - padX),
                    y: Math.max(0, y0 - padY),
                    w: (x1 - x0) + padX * 2,
                    h: (y1 - y0) + padY * 2,
                },
                iconRect: {
                    x: Math.max(0, cx - Math.round(iconW / 2)),
                    y: Math.max(0, y0 - iconH - iconGapY),
                    w: iconW,
                    h: iconH,
                },
                ...(slotScales ? { scales: slotScales } : {}),
            })
        }
    }

    return slots
}

/**
 * Dynamically detect Airship crates (works for 4, 6, or 8 crates at any player level & resolution)
 * by locating outlined have/need digit labels inside the Airship wooden shelf.
 */
async function detectAirshipDynamicSlots(screenshotInput, shelfRect, geomScale = 1.0, iconRenderScale = null) {
    // icons/ catalog is always normalized to Gate 0 1.0x (1280x600 design), so scale icon matching by renderScale (0.78125 on 1000x1000),
    // while box pixel geometry uses geomScale (1.0 on 1000x1000, renderScale on Gate 0).
    const iconScale = iconRenderScale !== null && Number.isFinite(Number(iconRenderScale)) ? Number(iconRenderScale) : geomScale
    const airshipScales = [0.64, 0.72, 0.79, 0.87, 0.95].map((v) => Number((v * iconScale).toFixed(3)))
    const ratio = iconScale / Math.max(0.1, geomScale)
    return await detectOwlDynamicSlots(screenshotInput, shelfRect, geomScale, {
        iconW: Math.round(88 * ratio),
        iconH: Math.round(72 * ratio),
        iconGapY: 0,
        tapOffsetY: -Math.round(36 * ratio),
        maxDarkLuma: 68,
        maxBandH: 34,
        scales: airshipScales,
    })
}

module.exports = {
    hasRedShortagePixels,
    hasGreenReadyPixels,
    parseHaveNeed,
    splitStacks,
    defaultOcrBatchCaller,
    analyzeOrderSlots,
    detectOwlDynamicSlots,
    detectAirshipDynamicSlots,
}
