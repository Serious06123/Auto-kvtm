#!/usr/bin/env node
/**
 * Collect unknown warehouse icons from a running/connected device by opening
 * Kho Nông Sản / Thành Phẩm / Khoáng Sản, cropping 4x4 brown cells, stripping
 * background, matching against the existing icon catalog, and saving any
 * unrecognized icons into data/unknown_icons/ for one-time labeling on Web UI.
 */
const fs = require('fs')
const path = require('path')
const Jimp = require('jimp')
const { createGeometry } = require('../server/src/engine/geometry')
const { getUiAnchors } = require('../server/src/games/sky-garden/anchors')
const { matchSlotIcon, sampleCornerBgRgb, UNKNOWN_DIR } = require('../server/src/games/sky-garden/itemMatcher')

/**
 * Compute 4x4 warehouse cell rectangles in screen px.
 * On 1000x1000 measured from live_ld14_wh_open.png:
 *   cols X = [87..141, 177..239, 269..330, 362..408] (~91px step)
 *   rows Y start around 450..690 (~85px step, 3-4 rows visible)
 */
function getWarehouseGridCells(geometry) {
    const cells = []
    if (geometry.isSquare1to1) {
        const s = geometry.squareScale
        const colCenters = [114, 208, 300, 392]
        const rowCenters = [485, 578, 670]
        const size = Math.round(68 * s)
        for (let r = 0; r < rowCenters.length; r++) {
            for (let c = 0; c < colCenters.length; c++) {
                const cx = Math.round(colCenters[c] * s)
                const cy = Math.round(rowCenters[r] * s)
                cells.push({
                    row: r,
                    col: c,
                    x: Math.max(0, cx - Math.round(size / 2)),
                    y: Math.max(0, cy - Math.round(size / 2)),
                    w: size,
                    h: size,
                })
            }
        }
        return cells
    }

    // Gate 0 FIXED_CENTER approximation mirroring `bando` left panel
    const colOffsets = [-555, -435, -315, -195]
    const rowOffsets = [-55, 65, 185]
    const size = Math.max(24, Math.round(82 * geometry.renderScale))
    for (let r = 0; r < rowOffsets.length; r++) {
        for (let c = 0; c < colOffsets.length; c++) {
            const pt = geometry.resolvePointToScreen({
                mode: 'FIXED_CENTER',
                x: colOffsets[c],
                y: rowOffsets[r],
                w: 0.001,
                h: 0.001,
            })
            cells.push({
                row: r,
                col: c,
                x: Math.max(0, Math.min(geometry.rawWidth - size, pt.x - Math.round(size / 2))),
                y: Math.max(0, Math.min(geometry.rawHeight - size, pt.y - Math.round(size / 2))),
                w: size,
                h: size,
            })
        }
    }
    return cells
}

function isEmptyDarkCell(cropJimp) {
    const bg = sampleCornerBgRgb(cropJimp)
    const w = cropJimp.bitmap.width
    const h = cropJimp.bitmap.height
    const data = cropJimp.bitmap.data
    let fgPixels = 0
    const total = w * h
    for (let i = 0; i < data.length; i += 4) {
        const diff = Math.abs(data[i] - bg.r) + Math.abs(data[i + 1] - bg.g) + Math.abs(data[i + 2] - bg.b)
        if (diff > 55) fgPixels++
    }
    return fgPixels / Math.max(1, total) < 0.08
}

async function scanWarehouseBuffer(screenshotBuf, geometry, meta = {}) {
    const img = await Jimp.read(screenshotBuf)
    const cells = getWarehouseGridCells(geometry || createGeometry(img.bitmap.width, img.bitmap.height))
    const matched = []
    const unknown = []
    let empty = 0

    for (const cell of cells) {
        const cw = Math.min(cell.w, img.bitmap.width - cell.x)
        const ch = Math.min(cell.h, img.bitmap.height - cell.y)
        if (cw < 16 || ch < 16) continue
        const crop = img.clone().crop(cell.x, cell.y, cw, ch)
        if (isEmptyDarkCell(crop)) {
            empty++
            continue
        }
        const res = await matchSlotIcon(crop, {
            saveUnknown: true,
            source: meta.source || 'warehouse-scan',
            threshold: 0.78,
            minMargin: 0.05,
        })
        if (res.itemKey) {
            matched.push({ ...cell, itemKey: res.itemKey, score: res.score })
        } else {
            unknown.push({ ...cell, unknownId: res.unknownId, bestGuess: res.bestGuess, score: res.score })
        }
    }
    return { totalCells: cells.length, matched, unknown, empty }
}

async function collectWarehouseFromDevice(deviceId, options = {}) {
    const { ADBHelper } = require('../server/src/engine/adb')
    const pages = Math.max(1, Math.min(6, Number(options.pages) || 2))
    const tabs = Array.isArray(options.tabs) && options.tabs.length > 0 ? options.tabs : [0, 1, 3]
    fs.mkdirSync(UNKNOWN_DIR, { recursive: true })

    // Capture initial screenshot to detect resolution
    const firstBuf = await ADBHelper.screencapBuffer(deviceId)
    const firstImg = await Jimp.read(firstBuf)
    const g = createGeometry(firstImg.bitmap.width, firstImg.bitmap.height)
    const anchors = getUiAnchors(g)
    const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

    const whBtn = g.resolvePointToScreen(anchors.warehouseOpenButton)
    await ADBHelper.tap(deviceId, whBtn.x, whBtn.y)
    await sleep(800)

    const summary = { deviceId, resolution: `${g.rawWidth}x${g.rawHeight}`, matchedCount: 0, unknownCount: 0, tabs: [] }
    try {
        for (const tabIdx of tabs) {
            const tabAnchor = anchors.sellOptions[tabIdx]
            if (tabAnchor) {
                const tp = g.resolvePointToScreen(tabAnchor)
                await ADBHelper.tap(deviceId, tp.x, tp.y)
                await sleep(600)
            }
            const tabRes = { tabIdx, matched: 0, unknown: 0 }
            for (let p = 0; p < pages; p++) {
                const buf = await ADBHelper.screencapBuffer(deviceId)
                const scan = await scanWarehouseBuffer(buf, g, { source: `wh-tab-${tabIdx}-p${p}` })
                tabRes.matched += scan.matched.length
                tabRes.unknown += scan.unknown.length
                summary.matchedCount += scan.matched.length
                summary.unknownCount += scan.unknown.length
                if (p < pages - 1) {
                    const cx = g.isSquare1to1 ? Math.round(250 * g.squareScale) : Math.round(g.rawWidth * 0.25)
                    const sy = g.isSquare1to1 ? Math.round(670 * g.squareScale) : Math.round(g.rawHeight * 0.72)
                    const ey = g.isSquare1to1 ? Math.round(455 * g.squareScale) : Math.round(g.rawHeight * 0.35)
                    await ADBHelper.swipe(deviceId, cx, sy, cx, ey, 450)
                    await sleep(600)
                }
            }
            summary.tabs.push(tabRes)
        }
    } finally {
        await ADBHelper.pressKey(deviceId, 4).catch(() => {})
    }
    return summary
}

module.exports = {
    getWarehouseGridCells,
    isEmptyDarkCell,
    scanWarehouseBuffer,
    collectWarehouseFromDevice,
}

if (require.main === module) {
    const dev = process.argv[2]
    if (!dev) {
        console.log('Usage: node scripts/collect_warehouse_icons.js <deviceId> [pages]')
        process.exit(1)
    }
    collectWarehouseFromDevice(dev, { pages: Number(process.argv[3]) || 2 })
        .then((res) => console.log(JSON.stringify(res, null, 2)))
        .catch((err) => {
            console.error(err)
            process.exit(1)
        })
}
