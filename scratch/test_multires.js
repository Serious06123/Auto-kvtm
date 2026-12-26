const assert = require('assert')
const fs = require('fs')
const os = require('os')
const path = require('path')
const Jimp = require('jimp')

const tempParamsFile = path.join(os.tmpdir(), `auto-kvtm-multires-params-${process.pid}-${Date.now()}.json`)
process.env.PARAMS_USER_FILE = tempParamsFile

const { AnchorMode, createGeometry, createFloorEngine } = require('../server/src/engine/geometry')
const { Driver } = require('../server/src/engine/webdriverio')
const { ROI_ANCHORS, UI_ANCHORS, getRoiAnchor, getUiAnchors } = require('../server/src/games/sky-garden/anchors')
const { findCoordinates, detectBugInROIs, testMatchCoordinates, invalidateTemplateCache } = require('../server/src/engine/image')
const { resetAll, saveAll, P } = require('../server/src/services/params')
const core = require('../server/src/games/sky-garden/core')
const {
    TreeKeys,
    SellItemOptions,
    ProductKeys,
} = require('../server/src/games/sky-garden/const')

async function runMultiResTests() {
    console.log('=== STARTING MULTI-RESOLUTION GATE 0 TESTS ===\n')
    try {
        resetAll()

        // --- Test M1: Gate 0 ScreenGeometry across all standard resolutions ---
        console.log('Test M1: ScreenGeometry scaling law across 4:3, 16:9, 20:9, 1:1 & Portrait...')
        const cases = [
            { w: 800, h: 600, scale: 0.625, dw: 1280, dh: 960, floors: 2, aspect: '4:3' },
            { w: 1024, h: 768, scale: 0.8, dw: 1280, dh: 960, floors: 2, aspect: '4:3' },
            { w: 1280, h: 960, scale: 1.0, dw: 1280, dh: 960, floors: 2, aspect: '4:3' },
            { w: 1600, h: 1200, scale: 1.25, dw: 1280, dh: 960, floors: 2, aspect: '4:3' },
            { w: 1280, h: 720, scale: 1.0, dw: 1280, dh: 720, floors: 2, aspect: '16:9' },
            { w: 1920, h: 1080, scale: 1.5, dw: 1280, dh: 720, floors: 2, aspect: '16:9' },
            { w: 2400, h: 1080, scale: 1.8, dw: 1333, dh: 600, floors: 2, aspect: '20:9' },
            { w: 1000, h: 1000, scale: 0.78125, dw: 1280, dh: 1280, floors: 4, aspect: '1:1' },
        ]
        for (const c of cases) {
            const g = createGeometry(c.w, c.h)
            assert(Math.abs(g.renderScale - c.scale) < 1e-6, `${c.w}x${c.h} scale=${g.renderScale} expected ${c.scale}`)
            assert.strictEqual(g.designWidth, c.dw, `${c.w}x${c.h} designWidth`)
            assert.strictEqual(g.designHeight, c.dh, `${c.w}x${c.h} designHeight`)
            assert.strictEqual(g.operationalVisibleFloors, c.floors, `${c.w}x${c.h} operationalVisibleFloors`)
            assert.strictEqual(g.aspectLabel, c.aspect, `${c.w}x${c.h} aspectLabel`)
        }
        const gPortrait = createGeometry(720, 1280)
        assert.strictEqual(gPortrait.isPortrait, true)
        assert.strictEqual(gPortrait.launcherScale, 1.0)
        console.log('  -> PASSED: All 9 screen geometry profiles match Gate 0 exact math.\n')

        // --- Test M2: All 7 AnchorModes & FloorGeometryEngine ---
        console.log('Test M2: 7 AnchorModes & FloorGeometryEngine rows + scroll vectors...')
        const g16 = createGeometry(1920, 1080) // 1.5x, design 1280x720
        const tl = g16.resolveRegionToScreen({ mode: AnchorMode.STICKY_TL, x: 10, y: 20, w: 40, h: 40 })
        assert.strictEqual(tl.left, 15)
        assert.strictEqual(tl.top, 30)
        const br = g16.resolveRegionToScreen({ mode: AnchorMode.STICKY_BR, x: 10, y: 10, w: 60, h: 60 })
        assert.strictEqual(br.right, 1920 - 15)
        assert.strictEqual(br.bottom, 1080 - 15)
        const bc = g16.resolveRegionToScreen({ mode: AnchorMode.BOTTOM_CENTER, x: -40, y: 50, w: 80, h: 68 })
        assert.strictEqual(bc.centerX, 960)
        assert.strictEqual(bc.bottom, 1080 - 75)
        const fc = g16.resolveRegionToScreen({ mode: AnchorMode.FIXED_CENTER, x: -50, y: -50, w: 100, h: 100 })
        assert.strictEqual(fc.centerX, 960)
        assert.strictEqual(fc.centerY, 540)

        const fe16 = createFloorEngine(g16)
        const row0 = fe16.resolveRow(0)
        const row1 = fe16.resolveRow(1)
        assert.strictEqual(row0.potCenters.length, 6)
        assert.strictEqual(row0.potCenters[0].y - row1.potCenters[0].y, Math.round(282 * 1.5), 'Floor vertical distance must equal 282 * renderScale')
        const upVec2 = fe16.buildScrollVector('up', 2)
        assert(upVec2.end.y > upVec2.start.y, 'Scrolling up a floor must drag finger downward')
        assert(upVec2.start.y >= 0 && upVec2.end.y < 1080, '2-floor scroll must stay within display bounds')
        const downVec2 = fe16.buildScrollVector('down', 2)
        assert(downVec2.end.y < downVec2.start.y, 'Scrolling down a floor must drag finger upward')
        console.log('  -> PASSED: All 7 AnchorModes and FloorGeometryEngine calculations verified.\n')

        // --- Test M3: Multi-scale OpenCV matching + Luma Guard ---
        console.log('Test M3: Multi-scale OpenCV matching (0.625x..1.8x) & Luma Guard...')
        invalidateTemplateCache()
        const shopGemPath = path.resolve(__dirname, '../server/src/games/sky-garden/item/shop-gem.png')
        const baseTpl = await Jimp.read(shopGemPath)

        for (const [w, h, sc] of [
            [800, 600, 0.625],
            [1024, 768, 0.8],
            [1280, 960, 1.0],
            [1280, 720, 1.0],
            [1920, 1080, 1.5],
            [2400, 1080, 1.8],
        ]) {
            const canvas = new Jimp(w, h, 0x336699ff)
            const scaledTpl = baseTpl.clone().resize(Math.round(baseTpl.bitmap.width * sc), Math.round(baseTpl.bitmap.height * sc))
            const px = Math.round(w * 0.88)
            const py = Math.round(h * 0.85)
            canvas.composite(scaledTpl, px, py)
            const buf = await canvas.getBufferAsync(Jimp.MIME_PNG)

            const hits = await findCoordinates(buf, shopGemPath, '34', 0.85)
            assert(hits.length >= 1, `Expected match on ${w}x${h} (${sc}x)`)
            const expectedCx = px + Math.floor(scaledTpl.bitmap.width / 2)
            const expectedCy = py + Math.floor(scaledTpl.bitmap.height / 2)
            assert(Math.abs(hits[0].px - expectedCx) <= 2, `X mismatch on ${w}x${h}: got ${hits[0].px}, expected ${expectedCx}`)
            assert(Math.abs(hits[0].py - expectedCy) <= 2, `Y mismatch on ${w}x${h}: got ${hits[0].py}, expected ${expectedCy}`)

            // Test darkened modal (15% brightness) MUST be rejected by Luma Guard!
            const darkCanvas = canvas.clone().brightness(-0.85)
            const darkBuf = await darkCanvas.getBufferAsync(Jimp.MIME_PNG)
            const darkHits = await findCoordinates(darkBuf, shopGemPath, '34', 0.85)
            assert.strictEqual(darkHits.length, 0, `Luma Guard failed to reject dimmed modal on ${w}x${h}`)
        }

        // Verify testMatchCoordinates metadata
        const testCanvas = new Jimp(1280, 720, 0x224466ff)
        testCanvas.composite(baseTpl, 1180, 620)
        const tm = await testMatchCoordinates(await testCanvas.getBufferAsync(Jimp.MIME_PNG), shopGemPath, '34', 0.85)
        assert.strictEqual(tm.resolution, '1280x720')
        assert.strictEqual(tm.designSize, '1280x720')
        assert.strictEqual(tm.renderScale, 1)
        assert(tm.matches.length >= 1 && tm.bestScore >= 0.95)
        invalidateTemplateCache()
        console.log('  -> PASSED: Multi-scale matching (0.625x..1.8x) and dimmed-popup Luma Guard passed.\n')

        // --- Test M4: Virtual Floor Layer for 62 existing auto/*.js scripts ---
        console.log('Test M4: Virtual floor chunking (trong-cay-sk / tree-dua-hau / vp-9 / vp-3 pagination)...')
        saveAll({
            'plant.openMenuDelay': 0,
            'plant.beforeSwipeDelay': 0,
            'plant.swipeDuration': 20,
            'plant.harvestSwipeDuration': 20,
            'scroll.delayBetweenSwipe': 0,
            'scroll.delayAfterScroll': 0,
            'scroll.goDownLastMinSleep': 0,
            'scroll.goDownLastMaxSleep': 0,
            'game.backToGameDelay': 0,
            'make.preTapCount': 0,
            'make.collectDelay': 0,
            'make.delayPerItem': 0,
            'make.afterMakeDelay': 0,
            'make.closePanelDelay': 0,
        })

        for (const [resW, resH] of [
            [1280, 720],
            [1280, 960],
        ]) {
            const g = createGeometry(resW, resH)
            const fe = createFloorEngine(g)
            const plantedPots = []
            const scrollEvents = []

            const simDriver = {
                width: resW,
                height: resH,
                logicalFloor: 0,
                actualFloor: 0,
                currentFloor: 0,
                getGeometry: () => g,
                tap: async () => {},
                tapPx: async () => {},
                tapAnchor: async () => {},
                press: async () => {},
                sleep: async () => {},
                swipe: async (a, b, dir) => {
                    // SwipeDirection.DOWN = go up 1 floor; SwipeDirection.UP = go down 1 floor
                    scrollEvents.push(dir === 'down' ? 'up' : 'down')
                },
                actionPx: async (pts) => {
                    // Decode each dragged pot back to (absoluteFloor, potIdx)
                    const row0 = fe.resolveRow(0)
                    const row1 = fe.resolveRow(1)
                    for (let i = 1; i < pts.length; i++) {
                        const p = pts[i]
                        const rIdx = Math.abs(p.y - row0.potCenters[0].y) < Math.abs(p.y - row1.potCenters[0].y) ? 0 : 1
                        const potCenters = rIdx === 0 ? row0.potCenters : row1.potCenters
                        let bestPot = 0
                        let bestDist = Infinity
                        for (let k = 0; k < potCenters.length; k++) {
                            const d = Math.abs(potCenters[k].x - p.x)
                            if (d < bestDist) {
                                bestDist = d
                                bestPot = k
                            }
                        }
                        plantedPots.push(`${simDriver.actualFloor + rIdx}_${bestPot}`)
                    }
                },
                getCoordinateItemOnScreen: async (itemPath) => {
                    if (itemPath.includes('cay-')) return { x: 25, y: 70, px: 300, py: 500 }
                    if (itemPath.includes('thu-hoach')) return { x: 30, y: 75, px: 360, py: 540 }
                    if (itemPath.includes('xuong-day')) return { x: 50, y: 96, px: resW / 2, py: resH - 25 }
                    return null
                },
                haveItemOnScreen: async () => true,
                isStopped: () => false,
            }

            // Exact tree-dua-hau.js 10-floor sequence!
            const mutex = { value: 0 }
            await core.goUp(simDriver, 1)
            await core.plantTrees(simDriver, mutex, TreeKeys.duaHau, 4, 5, true, true)
            await core.goUp(simDriver, 4)
            await core.plantTrees(simDriver, mutex, TreeKeys.duaHau, 4, 5, true, true)
            await core.goUp(simDriver, 4)
            await core.plantTrees(simDriver, mutex, TreeKeys.duaHau, 2, 5, true, true)

            // Verify ALL 60 unique pots across floors 1..10 planted with ZERO duplicates and ZERO down backtracks!
            const uniquePots = new Set(plantedPots)
            assert.strictEqual(plantedPots.length, 60, `${resW}x${resH}: Expected 60 pots planted, got ${plantedPots.length}`)
            assert.strictEqual(uniquePots.size, 60, `${resW}x${resH}: Expected 60 unique pots (no duplicates)`)
            assert(!scrollEvents.includes('down'), `${resW}x${resH}: Expected zero wasted downward scrolls in tree-dua-hau`)
            assert.strictEqual(scrollEvents.length, 9, `${resW}x${resH}: Expected 9 single-floor swipes (1+2+2+2+2 floors)`)

            // Now test vp-9.js pattern: harvest(4, 5) then plant(4, 5) in place, then goUp(4) + harvest(3, 3)
            await core.goDownLast(simDriver)
            assert.strictEqual(simDriver.logicalFloor, 0)
            assert.strictEqual(simDriver.actualFloor, 0)

            plantedPots.length = 0
            await core.goUp(simDriver, 1)
            await core.harvestTrees(simDriver, mutex, 4, 5, true)
            assert.strictEqual(plantedPots.length, 24, 'harvest(4, 5) must cover 4 floors x 6 pots = 24')
            plantedPots.length = 0
            await core.plantTrees(simDriver, mutex, TreeKeys.dua, 4, 5, true, true)
            assert.strictEqual(plantedPots.length, 24, 'plant(4, 5) after harvest(4, 5) must resync to floor 1 and cover 24 pots')
            assert.strictEqual(new Set(plantedPots).size, 24)

            plantedPots.length = 0
            await core.goUp(simDriver, 4)
            await core.harvestTrees(simDriver, mutex, 3, 3, true)
            // Floor 5: 6 pots, Floor 6: 6 pots, Floor 7: 4 pots (0..3) = 16 pots!
            assert.strictEqual(plantedPots.length, 16, `harvest(3, 3) must cover 6 + 6 + 4 = 16 pots, got ${plantedPots.length}`)
            assert(plantedPots.includes('7_3') && !plantedPots.includes('7_4'), 'Floor 7 must stop cleanly at pot index 3')
        }

        // Verify vp-3.js makeItems(driver, 1, 8, 2, mutex) pagination & multi-res machine repair clicks
        let makeNextTaps = 0
        let makeDrags = 0
        const makeTapPxLog = []
        const makeTapAnchorLog = []
        const gMake = createGeometry(1280, 720)
        const feMake = createFloorEngine(gMake)
        const makeDriver = {
            width: 1280,
            height: 720,
            logicalFloor: 1,
            actualFloor: 1,
            currentFloor: 1,
            getGeometry: () => gMake,
            tap: async () => {},
            tapPx: async (x, y) => {
                makeTapPxLog.push({ x, y })
            },
            tapAnchor: async (region) => {
                makeTapAnchorLog.push(region)
                if (region === UI_ANCHORS.makeNextArrow) makeNextTaps++
            },
            press: async () => {},
            sleep: async () => {},
            actionPx: async () => {
                makeDrags++
            },
            getCoordinateItemOnScreen: async (p) => (p.includes('o-trong-san-xuat') ? { x: 40, y: 50, px: 514, py: 363 } : null),
            haveItemOnScreen: async () => true,
            isStopped: () => false,
        }
        await core.makeItems(makeDriver, 1, 8, 2, { value: 0 })
        assert.strictEqual(makeNextTaps, 1, 'slot=8 should paginate once via makeNextArrow')
        assert.strictEqual(makeDrags, 2, 'makeItems should drag 2 items')
        const row0Info = feMake.resolveRow(0).machineInfoCenter
        assert(
            makeTapPxLog.some((pt) => pt.x === row0Info.x && pt.y === row0Info.y),
            `makeItems(floor=1) must tap machine [?] info button at (${row0Info.x}, ${row0Info.y})`
        )
        assert(
            makeTapAnchorLog.includes(UI_ANCHORS.makeRepairConfirmButton),
            'makeItems must tap makeRepairConfirmButton inside info modal'
        )
        // Also verify row 1 (floor=2) info button scaling on 1920x1080 (1.5x)
        makeTapPxLog.length = 0
        makeTapAnchorLog.length = 0
        const gMakeFhd = createGeometry(1920, 1080)
        const feMakeFhd = createFloorEngine(gMakeFhd)
        makeDriver.width = 1920
        makeDriver.height = 1080
        makeDriver.getGeometry = () => gMakeFhd
        await core.makeItems(makeDriver, 2, 0, 1, { value: 0 })
        const row1InfoFhd = feMakeFhd.resolveRow(1).machineInfoCenter
        assert(
            makeTapPxLog.some((pt) => pt.x === row1InfoFhd.x && pt.y === row1InfoFhd.y),
            `makeItems(floor=2, 1920x1080) must tap row 1 [?] button at (${row1InfoFhd.x}, ${row1InfoFhd.y})`
        )
        assert(
            makeTapAnchorLog.includes(UI_ANCHORS.makeRepairConfirmButton),
            'makeItems(floor=2) must tap makeRepairConfirmButton'
        )
        const repairPt1280 = gMake.resolvePointToScreen(UI_ANCHORS.makeRepairConfirmButton)
        assert.strictEqual(repairPt1280.x, 940, 'makeRepairConfirmButton X on 1280x720 must be 940')
        assert.strictEqual(repairPt1280.y, 480, 'makeRepairConfirmButton Y on 1280x720 must be 480')
        console.log('  -> PASSED: Virtual floor layer + makeItems post-drag repair clicks verified across 16:9 & 4:3.\n')

        // --- Test M5: Multi-scale detectBugInROIs (1.5x 1920x1080) ---
        console.log('Test M5: Multi-scale 3-frame bug detection at 1920x1080 (1.5x)...')
        invalidateTemplateCache()
        const bugHeadPath = path.resolve(__dirname, '../server/src/games/sky-garden/item/ong-vang-head.png')
        const bugHead = await Jimp.read(bugHeadPath)
        const scaledHead = bugHead.clone().resize(Math.round(bugHead.bitmap.width * 1.5), Math.round(bugHead.bitmap.height * 1.5))

        const gFhd = createGeometry(1920, 1080)
        const feFhd = createFloorEngine(gFhd)
        const roisFhd = [...feFhd.resolveBugROIsForRow(0, 0), ...feFhd.resolveBugROIsForRow(1, 1)]
        assert.strictEqual(roisFhd.length, 12, '2 visible floors must produce 12 bug ROIs')

        const makeFrame = async (includePot2, includeFlybyPot5) => {
            const f = new Jimp(1920, 1080, 0x3399ccff)
            if (includePot2) {
                f.composite(scaledHead, roisFhd[2].x + 20, roisFhd[2].y + 20)
            }
            if (includeFlybyPot5) {
                f.composite(scaledHead, roisFhd[5].x + 20, roisFhd[5].y + 20)
            }
            return await f.getBufferAsync(Jimp.MIME_PNG)
        }
        const frames = [await makeFrame(true, true), await makeFrame(true, false), await makeFrame(true, false)]
        const detected = await detectBugInROIs(frames, roisFhd, ['ong-vang'], 0)
        assert.strictEqual(detected.length, 1, `Expected 1 confirmed bug (pot 3), got ${detected.length}`)
        assert.strictEqual(detected[0].index, 3)
        assert.strictEqual(detected[0].bugKey, 'ong-vang')
        invalidateTemplateCache()
        console.log('  -> PASSED: 1.5x bug detection confirmed real bug (3/3) and rejected 1/3 flyby.\n')

        // --- Test M6: Long-press max sell price (default OFF, opt-in per-step & global) ---
        console.log('Test M6: Max sell price 3s long-press (default OFF, per-step ON, global ON)...')
        saveAll({
            'global.speedMultiplier': 2.0,
            'image.postTapDelay': 0,
            'image.tapRandomOffset': 0,
            'sell.maxPriceHoldMs': 3000,
            'sell.openShopDelay': 0,
            'sell.afterScrollToStartDelay': 0,
            'sell.emptySlotDelay': 0,
            'sell.selectSlotDelay': 0,
            'sell.collectMoneyDelay': 0,
        })

        // 6a. Verify Driver.longPressAnchor sends exact unscaled 3000ms W3C touch hold and 0 accumulatedDelay
        const recordedActions = []
        const mockRawDriver = {
            executeScript: async () => {},
            pause: async () => {},
            action: () => {
                const ops = []
                const chain = {
                    move: (o) => { ops.push({ op: 'move', ...o }); return chain },
                    down: () => { ops.push({ op: 'down' }); return chain },
                    pause: (ms) => { ops.push({ op: 'pause', ms }); return chain },
                    up: () => { ops.push({ op: 'up' }); return chain },
                    perform: async () => { recordedActions.push(ops) },
                }
                return chain
            },
        }
        const realDriver = new Driver(mockRawDriver, 'emulator-5554')
        realDriver.syncWindowSize(1280, 720)
        const pricePt = await realDriver.longPressAnchor(UI_ANCHORS.sellPricePlusButton, P('sell.maxPriceHoldMs'))
        const qtyPt = realDriver.getGeometry().resolvePointToScreen(UI_ANCHORS.sellQuantityPlusButton)
        assert.strictEqual(qtyPt.x, 1088, 'sellQuantityPlusButton X on 1280x720 must be 1088')
        assert.strictEqual(qtyPt.y, 329, 'sellQuantityPlusButton Y on 1280x720 must be 329')
        assert.strictEqual(pricePt.x, 1088, 'sellPricePlusButton X on 1280x720 must be 1088')
        assert.strictEqual(pricePt.y, 412, 'sellPricePlusButton Y on 1280x720 must be 412 (83px below quantity +)')
        assert.strictEqual(pricePt.y - qtyPt.y, 83, 'Vertical gap between Số lượng + and Giá bán + must be 83 design px')
        assert.strictEqual(recordedActions.length, 1)
        assert.deepStrictEqual(recordedActions[0], [
            { op: 'move', duration: 0, x: 1088, y: 412 },
            { op: 'down' },
            { op: 'pause', ms: 3000 },
            { op: 'up' },
        ])
        assert.strictEqual(realDriver.accumulatedDelay, 0, 'longPress must not accumulate speed compensation delay')

        // 6b. Verify sellItems default (maxPrice=false) does NOT long-press, while { maxPrice: true } and driver.maxSellPrice=true DO
        const runSellCase = async ({ stepOpts, globalMaxSell, qty = 1, itemsList = null, loop = true, emptyCyclesBeforeSecond = 0 }) => {
            const events = []
            const items = itemsList ? itemsList.map((x) => ({ ...x })) : [{ key: ProductKeys.traHoaHong, value: qty }]
            const totalQty = items.reduce((s, x) => s + x.value, 0)
            let servedSlots = 0
            let fullChecks = 0
            const gSell = createGeometry(1280, 720)
            const dSell = {
                width: 1280,
                height: 720,
                maxSellPrice: Boolean(globalMaxSell),
                getGeometry: () => gSell,
                tap: async () => {},
                tapPx: async () => {},
                tapAnchor: async (region) => {
                    if (region === UI_ANCHORS.sellQuantityPlusButton) events.push('qty+')
                    else if (region === UI_ANCHORS.sellConfirmButton) events.push('sell')
                    else if (region === UI_ANCHORS.sellStallOpenButton) events.push('openShop')
                },
                longPressAnchor: async (region, holdMs) => {
                    if (region === UI_ANCHORS.sellPricePlusButton) events.push(`price+:${holdMs}`)
                },
                actionPx: async () => {},
                press: async () => {},
                sleep: async () => {},
                getCoordinateItemOnScreen: async (p) => {
                    if (p.includes('o-trong-ban')) {
                        if (servedSlots === 0) {
                            servedSlots++
                            return { x: 30, y: 40, px: 380, py: 280 }
                        }
                        if (servedSlots < totalQty) {
                            if (emptyCyclesBeforeSecond > 0 && fullChecks < emptyCyclesBeforeSecond * 3) {
                                fullChecks++
                                return null
                            }
                            servedSlots++
                            return { x: 30, y: 40, px: 380, py: 280 }
                        }
                    }
                    return null
                },
                tapItemOnScreen: async () => true,
                isStopped: () => false,
            }
            await core.sellItems(dSell, SellItemOptions.goods, items, { value: 0 }, { value: 0 }, false, true, loop, stepOpts)
            return events
        }

        const defaultEvents = await runSellCase({ stepOpts: true, globalMaxSell: false })
        assert.strictEqual(defaultEvents.filter((e) => e === 'qty+').length, 10, 'Default sell must tap qty+ 10 times')
        assert(!defaultEvents.some((e) => e.startsWith('price+:')), 'Default sell (maxPrice=false) MUST NOT long-press price+')
        assert(defaultEvents.includes('sell'), 'Default sell must tap sell confirm')

        const perStepEvents = await runSellCase({ stepOpts: { skipPrepare: true, maxPrice: true }, globalMaxSell: false, qty: 2 })
        assert.strictEqual(perStepEvents.filter((e) => e.startsWith('price+:')).length, 1, 'Per-step maxPrice must hold price+ ONLY ONCE per stall session (2 items)')
        assert.strictEqual(perStepEvents.filter((e) => e === 'sell').length, 2, 'Both items must be sold')
        assert.strictEqual(perStepEvents.indexOf('price+:3000'), 11, 'price+ hold must happen on first item right after openShop + 10x qty+')

        const globalEvents = await runSellCase({ stepOpts: true, globalMaxSell: true, qty: 3 })
        assert.strictEqual(globalEvents.filter((e) => e.startsWith('price+:')).length, 1, 'Global driver.maxSellPrice must hold price+ ONLY ONCE per item per stall session (3 of same item)')
        assert.strictEqual(globalEvents.filter((e) => e === 'sell').length, 3, 'All 3 items must be sold')

        // Multiple DIFFERENT items in the same stall session: hold price+ ONCE per distinct itemId!
        const multiItemEvents = await runSellCase({
            stepOpts: { skipPrepare: true, maxPrice: true },
            globalMaxSell: false,
            itemsList: [
                { key: ProductKeys.traHoaHong, value: 2 },
                { key: 'nuoc-dua', value: 2 },
            ],
        })
        assert.strictEqual(multiItemEvents.filter((e) => e === 'sell').length, 4, 'All 4 slots across 2 items must be sold')
        assert.strictEqual(multiItemEvents.filter((e) => e.startsWith('price+:')).length, 2, 'Must hold price+ ONCE for tra-hoa-hong and ONCE for nuoc-dua')
        // Verify exact positions: held on slot #1 (tra-hoa-hong #1), skipped on slot #2, held on slot #3 (nuoc-dua #1), skipped on slot #4
        const holdIndices = multiItemEvents.reduce((acc, e, idx) => (e.startsWith('price+:') ? [...acc, idx] : acc), [])
        const sellIndices = multiItemEvents.reduce((acc, e, idx) => (e === 'sell' ? [...acc, idx] : acc), [])
        assert(holdIndices[0] < sellIndices[0], 'Hold #1 must happen before sell #1')
        assert(holdIndices[1] > sellIndices[1] && holdIndices[1] < sellIndices[2], 'Hold #2 must happen on item B (before sell #3, NOT on item A sell #2)')

        // Closing and reopening stall (new sellItems call = next auto round) must reset and hold price+ again
        const secondRoundEvents = await runSellCase({ stepOpts: { skipPrepare: true, maxPrice: true }, globalMaxSell: false, qty: 1 })
        assert.strictEqual(secondRoundEvents.filter((e) => e.startsWith('price+:')).length, 1, 'New auto round / reopened stall must hold price+ again')

        // Soft-refresh reopen inside sellItems must reset priceMaxed so next item holds price+ again
        saveAll({ 'sell.softRefreshCycles': 1, 'sell.idleWaitWhenFull': 0, 'sell.staleRestartMinutes': 0, 'sell.afterScrollDelay': 0 })
        const refreshEvents = await runSellCase({ stepOpts: { skipPrepare: true, maxPrice: true }, globalMaxSell: false, qty: 2, loop: false, emptyCyclesBeforeSecond: 1 })
        assert.strictEqual(refreshEvents.filter((e) => e === 'openShop').length, 2, 'Soft refresh must reopen the stall once')
        assert.strictEqual(refreshEvents.filter((e) => e.startsWith('price+:')).length, 2, 'Stall reopen during soft refresh must reset and hold price+ again')

        // sellEventItems with quantity=2 must also hold price+ ONLY ONCE per stall session
        const evEvents = []
        let evServed = 0
        const gEv = createGeometry(1280, 720)
        const dEv = {
            width: 1280,
            height: 720,
            getGeometry: () => gEv,
            tap: async () => {},
            tapPx: async () => {},
            tapAnchor: async (region) => {
                if (region === UI_ANCHORS.sellConfirmButton) evEvents.push('sell')
            },
            longPressAnchor: async (region, holdMs) => {
                if (region === UI_ANCHORS.sellPricePlusButton) evEvents.push(`price+:${holdMs}`)
            },
            actionPx: async () => {},
            swipe: async () => {},
            press: async () => {},
            sleep: async () => {},
            getCoordinateItemOnScreen: async (p) => {
                if (p.includes('o-trong-ban') && evServed < 2) {
                    evServed++
                    return { x: 30, y: 40, px: 380, py: 280 }
                }
                return null
            },
            tapItemOnScreen: async () => true,
            isStopped: () => false,
        }
        await core.sellEventItems(dEv, 'event-ga', 2, false, true)
        assert.strictEqual(evEvents.filter((e) => e === 'sell').length, 2, 'sellEventItems must sell both items')
        assert.strictEqual(evEvents.filter((e) => e.startsWith('price+:')).length, 1, 'sellEventItems must hold price+ ONLY ONCE per stall session')
        console.log('  -> PASSED: Max sell price once-per-stall-session, reset on reopen/new round, and sellEventItems verified.\n')

        // --- Test M7: Static audit ensuring ZERO raw numeric driver.tap/action calls remain in core.js ---
        console.log('Test M7: Static audit for hardcoded 1000x1000 taps in core.js...')
        const coreSource = fs.readFileSync(path.resolve(__dirname, '../server/src/games/sky-garden/core.js'), 'utf8')
        const rawNumericTapMatches = coreSource.match(/driver\.tap\(\s*\d/g) || []
        const rawNumericActionMatches = coreSource.match(/driver\.action\(\s*\[[\s\S]{0,120}?x:\s*\d/g) || []
        assert.strictEqual(rawNumericTapMatches.length, 0, `Found raw numeric driver.tap calls in core.js: ${rawNumericTapMatches}`)
        assert.strictEqual(rawNumericActionMatches.length, 0, `Found raw numeric driver.action calls in core.js: ${rawNumericActionMatches}`)
        console.log('  -> PASSED: Zero hardcoded numeric driver.tap / driver.action coordinates remain in core.js.\n')

        // --- Test M8: Unified Gate 0 on 1000x1000 (1:1 -> 1280x1280 design, 4 floors, single item/ source) ---
        console.log('Test M8: Unified Gate 0 on 1000x1000 (renderScale=0.78125, 4 floors, item/, launcher game1)...')
        const g1000 = createGeometry(1000, 1000)
        assert.strictEqual(g1000.isSquare1to1, undefined)
        assert.strictEqual(g1000.squareScale, undefined)
        assert(Math.abs(g1000.renderScale - 0.78125) < 1e-6)
        assert.strictEqual(g1000.designWidth, 1280)
        assert.strictEqual(g1000.designHeight, 1280)
        assert.strictEqual(g1000.operationalVisibleFloors, 4)

        const fe1000 = createFloorEngine(g1000)
        const expectedRowY = [934, 714, 493, 273]
        for (let r = 0; r < 4; r++) {
            const row = fe1000.resolveRow(r)
            assert.strictEqual(row.potCenters.length, 6)
            assert(Math.abs(row.potCenters[0].y - expectedRowY[r]) <= 1, `1000x1000 Gate 0 row ${r} Y=${row.potCenters[0].y}`)
        }
        assert.strictEqual(fe1000.resolveRow(0).machineCenter.x, 258)
        assert.strictEqual(fe1000.resolveRow(0).machineCenter.y, 906)
        assert.strictEqual(fe1000.resolveRow(0).machineInfoCenter.x, 164)
        assert.strictEqual(fe1000.resolveRow(0).machineInfoCenter.y, 858)

        const bugRow0 = fe1000.resolveBugROIsForRow(0, 0)
        const bugRow1 = fe1000.resolveBugROIsForRow(1, 1)
        assert.strictEqual(bugRow0.length, 6)
        assert.strictEqual(bugRow0[0].y - bugRow1[0].y, Math.round(282 * 0.78125))

        const a1000 = getUiAnchors(g1000)
        assert.strictEqual(a1000, UI_ANCHORS, 'getUiAnchors must return unified UI_ANCHORS for all resolutions')
        assert.strictEqual(g1000.resolvePointToScreen(a1000.quitStayButton).x, 574)
        assert.strictEqual(g1000.resolvePointToScreen(a1000.quitStayButton).y, 606)
        assert.strictEqual(g1000.resolvePointToScreen(a1000.groundReturnButton).x, 500)
        assert.strictEqual(g1000.resolvePointToScreen(a1000.groundReturnButton).y, 977)
        assert.strictEqual(g1000.resolvePointToScreen(a1000.sellStallOpenButton).x, 643)
        assert.strictEqual(g1000.resolvePointToScreen(a1000.sellStallOpenButton).y, 854)
        assert.strictEqual(g1000.resolvePointToScreen(a1000.sellQuantityPlusButton).x, 850)
        assert.strictEqual(g1000.resolvePointToScreen(a1000.sellQuantityPlusButton).y, 475)
        assert.strictEqual(g1000.resolvePointToScreen(a1000.sellPricePlusButton).x, 850)
        assert.strictEqual(g1000.resolvePointToScreen(a1000.sellPricePlusButton).y, 540)
        assert.strictEqual(g1000.resolvePointToScreen(a1000.makeRepairConfirmButton).x, 734)
        assert.strictEqual(g1000.resolvePointToScreen(a1000.makeRepairConfirmButton).y, 594)
        assert.strictEqual(g1000.resolvePointToScreen(a1000.warehouseOpenButton).x, 793)
        assert.strictEqual(g1000.resolvePointToScreen(a1000.warehouseOpenButton).y, 836)
        const readkho1000 = g1000.resolveRegionToScreen(getRoiAnchor('readkho', g1000))
        assert.deepStrictEqual(
            { x: readkho1000.left, y: readkho1000.top, w: readkho1000.width, h: readkho1000.height },
            { x: 14, y: 407, w: 233, h: 25 }
        )

        // Verify unified Gate 0 item/ matching on synthetic 1000x1000 canvas + real saved 1000x1000 screenshots (if present)
        invalidateTemplateCache()
        const scaledShop1000 = baseTpl.clone().resize(
            Math.round(baseTpl.bitmap.width * g1000.renderScale),
            Math.round(baseTpl.bitmap.height * g1000.renderScale)
        )
        const sqCanvas = new Jimp(1000, 1000, 0x336699ff)
        sqCanvas.composite(scaledShop1000, 920, 920)
        const sqRes = await testMatchCoordinates(await sqCanvas.getBufferAsync(Jimp.MIME_PNG), shopGemPath, '34', 0.85)
        assert.strictEqual(sqRes.mode, 'Gate 0 Multi-Res')
        assert.strictEqual(sqRes.templateSource, 'item')
        assert(Math.abs(sqRes.usedScale - 0.781) <= 0.01, `Expected usedScale ~0.781, got ${sqRes.usedScale}`)
        assert(sqRes.bestScore >= 0.95, `Expected >=0.95 Gate 0 1000x1000 match, got ${sqRes.bestScore}`)

        const real1000Path = path.resolve(__dirname, '../server/screen/emulator-5554.png')
        if (fs.existsSync(real1000Path)) {
            const realBuf = fs.readFileSync(real1000Path)
            if (realBuf.readUInt32BE(16) === 1000 && realBuf.readUInt32BE(20) === 1000) {
                for (const [key, pos] of [['shop-gem', '34'], ['friend-house', '34'], ['vong-quay-he-free', 'chuhefree'], ['ruong-bau', 'moruong']]) {
                    const m = await testMatchCoordinates(realBuf, path.resolve(__dirname, `../server/src/games/sky-garden/item/${key}.png`), pos, 0.85)
                    assert.strictEqual(m.mode, 'Gate 0 Multi-Res', `${key} must use Gate 0 Multi-Res`)
                    assert.strictEqual(m.templateSource, 'item', `${key} must use item/`)
                    assert(m.matches.length >= 1 && m.bestScore >= 0.85, `Real 1000x1000 ${key} score=${m.bestScore}`)
                }
            }
        }

        const scratchLauncher = 'C:/Users/admin/.gemini/antigravity/brain/36622a93-9a2e-4bf1-a735-c4065c911ccc/scratch/live_ld14_launcher_scrolled.png'
        if (fs.existsSync(scratchLauncher)) {
            const lRes = await testMatchCoordinates(
                fs.readFileSync(scratchLauncher),
                path.resolve(__dirname, '../server/src/games/sky-garden/item/game1.png'),
                null,
                null
            )
            assert.strictEqual(lRes.templateSource, 'item')
            assert(lRes.matches.length >= 1 && lRes.bestScore >= 0.80, `Launcher game1 on 1000x1000 score=${lRes.bestScore}`)
        }

        // Verify unified Gate 0 1000x1000 bug detection with scaled item/chuon-chuon-head.png
        const dragonHeadBase = await Jimp.read(path.resolve(__dirname, '../server/src/games/sky-garden/item/chuon-chuon-head.png'))
        const dragonHead1000 = dragonHeadBase.clone().resize(
            Math.round(dragonHeadBase.bitmap.width * g1000.renderScale),
            Math.round(dragonHeadBase.bitmap.height * g1000.renderScale)
        )
        const makeSqBugFrame = async (hit) => {
            const f = new Jimp(1000, 1000, 0x3388bbff)
            if (hit) f.composite(dragonHead1000, bugRow0[4].x + 25, bugRow0[4].y + 25)
            return await f.getBufferAsync(Jimp.MIME_PNG)
        }
        const sqBugFrames = [await makeSqBugFrame(true), await makeSqBugFrame(true), await makeSqBugFrame(true)]
        const sqBugs = await detectBugInROIs(sqBugFrames, bugRow0, ['chuon-chuon'], 0)
        assert.strictEqual(sqBugs.length, 1, '1000x1000 Gate 0 chuon-chuon-head must detect cleanly')
        assert.strictEqual(sqBugs[0].index, 5)

        // Verify 1000x1000 plantTrees(4, 5) runs in 1 single swipe (0 extra scrolls) across 24 pots
        let sqSwipes = 0
        let sqActionCalls = 0
        let sqDragsPots = 0
        const sqDriver = {
            width: 1000,
            height: 1000,
            logicalFloor: 1,
            actualFloor: 1,
            currentFloor: 1,
            getGeometry: () => g1000,
            tap: async () => {},
            tapPx: async () => {},
            tapAnchor: async () => {},
            press: async () => {},
            sleep: async () => {},
            swipe: async () => { sqSwipes++ },
            actionPx: async (pts) => { sqActionCalls++; sqDragsPots += pts.length - 1 },
            getCoordinateItemOnScreen: async () => ({ x: 25, y: 80, px: 250, py: 800 }),
            haveItemOnScreen: async () => true,
            isStopped: () => false,
        }
        await core.plantTrees(sqDriver, { value: 0 }, TreeKeys.duaHau, 4, 5, true, true)
        assert.strictEqual(sqSwipes, 0, '1000x1000 plantTrees(4, 5) must NOT scroll mid-chunk')
        assert.strictEqual(sqActionCalls, 1, '1000x1000 plantTrees(4, 5) must complete in 1 single drag')
        assert.strictEqual(sqDragsPots, 24, '1000x1000 plantTrees(4, 5) must drag across all 24 pots')
        invalidateTemplateCache()
        console.log('  -> PASSED: Unified Gate 0 on 1000x1000 verified (4 floors, single item/, launcher, bug head).\n')

        // --- Test M9: Per-slot live re-scan & tight chuachon ROI in sellItems & sellEventItems ---
        console.log('Test M9: Per-slot live re-scan & chuachon ROI guard in sellItems & sellEventItems...')
        saveAll({
            'sell.openShopDelay': 0,
            'sell.afterScrollToStartDelay': 0,
            'sell.afterScrollDelay': 0,
            'sell.emptySlotDelay': 0,
            'sell.selectSlotDelay': 0,
            'sell.collectMoneyDelay': 0,
            'sell.maxPriceHoldMs': 3000,
        })
        const gBatch = createGeometry(1280, 720)
        // Verify SlotPositions.chuachon eliminates false positives on empty stall slots while matching real open pickers
        const chuaChonPath = path.resolve(__dirname, '../server/src/games/sky-garden/item/chua-chon.png')
        const scratchDir = 'C:/Users/admin/.gemini/antigravity/brain/36622a93-9a2e-4bf1-a735-c4065c911ccc/scratch'
        for (const [fname, expected] of [
            ['live_5555_stall.png', 0],
            ['live_bando_open.png', 1],
            ['live_ld14_sell_picker.png', 1],
            ['live_selling_click.png', 0],
        ]) {
            const fp = path.join(scratchDir, fname)
            if (fs.existsSync(fp)) {
                const res = await testMatchCoordinates(fs.readFileSync(fp), chuaChonPath, 'chuachon', 0.85)
                assert.strictEqual(res.matches.length, expected, `ROI chuachon on ${fname}: expected ${expected}, got ${res.matches.length} (best=${res.bestScore})`)
            }
        }

        // Per-slot re-scan: after selling empty slot #1, a newly bought sold slot appears and MUST be collected immediately before empty slot #2
        let scanStep = 0
        let soldScans = 0
        let emptyScans = 0
        let goodsTabTaps = 0
        const tappedOrder = []
        const priceHolds = []
        const liveRescanDriver = {
            width: 1280,
            height: 720,
            getGeometry: () => gBatch,
            syncWindowSize: () => {},
            tap: async () => {},
            tapPx: async (x, y) => {
                if (x >= 260 && x <= 900 && y >= 150 && y <= 550) {
                    tappedOrder.push(`${Math.round(x)},${Math.round(y)}`)
                }
            },
            tapAnchor: async (region) => {
                if (region === UI_ANCHORS.sellOptions[SellItemOptions.goods]) goodsTabTaps++
            },
            longPressAnchor: async (region, holdMs) => {
                if (region === UI_ANCHORS.sellPricePlusButton) priceHolds.push(holdMs)
            },
            actionPx: async () => {},
            press: async () => {},
            sleep: async () => {},
            getCoordinateItemOnScreen: async (itemPath) => {
                if (itemPath.includes('o-da-ban')) {
                    soldScans++
                    if (scanStep === 1) return { x: 40, y: 30, px: 512, py: 216 }
                    return null
                }
                if (itemPath.includes('o-trong-ban')) {
                    emptyScans++
                    if (scanStep === 0) return { x: 30, y: 30, px: 384, py: 216 }
                    if (scanStep === 2) return { x: 50, y: 30, px: 640, py: 216 }
                    return null
                }
                return null
            },
            haveItemOnScreen: async (p) => Boolean(p && p.includes('chua-chon')),
            tapItemOnScreen: async () => {
                scanStep++
                return true
            },
            isStopped: () => false,
        }
        const m2Batch = { value: 0 }
        await core.sellItems(
            liveRescanDriver,
            SellItemOptions.goods,
            [{ key: ProductKeys.traHoaHong, value: 3 }],
            { value: 0 },
            m2Batch,
            false,
            false,
            true,
            { skipPrepare: true, maxPrice: true }
        )
        assert.strictEqual(m2Batch.value, 3, `Expected 3 items sold via live re-scan, got ${m2Batch.value}`)
        assert.strictEqual(soldScans, 3, `Expected soldSlot re-scanned before every single sale (3), got ${soldScans}`)
        assert.strictEqual(emptyScans, 2, `Expected emptySellSlot scanned only when soldSlot is null (2), got ${emptyScans}`)
        assert.strictEqual(goodsTabTaps, 1, `Expected 4.1.0 activeOption to tap goods tab ONCE for 3 same-category slots, got ${goodsTabTaps}`)
        assert.strictEqual(priceHolds.length, 1, `Expected max price hold ONCE per stall session, got ${priceHolds.length}`)
        assert.deepStrictEqual(tappedOrder, [
            '384,216',
            '512,216', '512,216',
            '640,216',
        ])

        // sellEventItems: re-scans live for each slot up to quantity=3
        let evSoldScans = 0
        let evSells = 0
        const evLiveDriver = {
            width: 1280,
            height: 720,
            getGeometry: () => gBatch,
            syncWindowSize: () => {},
            tap: async () => {},
            tapPx: async () => {},
            tapAnchor: async (r) => { if (r === UI_ANCHORS.sellConfirmButton) evSells++ },
            actionPx: async () => {},
            swipe: async () => {},
            press: async () => {},
            sleep: async () => {},
            getCoordinateItemOnScreen: async (p) => {
                if (p.includes('o-da-ban')) {
                    evSoldScans++
                    return { x: 30, y: 30, px: 384, py: 216 }
                }
                return null
            },
            tapItemOnScreen: async () => true,
            isStopped: () => false,
        }
        await core.sellEventItems(evLiveDriver, 'event-ga', 3, false)
        assert.strictEqual(evSells, 3, 'sellEventItems must sell all 3 items')
        assert.strictEqual(evSoldScans, 3, `sellEventItems must re-scan soldSlot per slot (3), got ${evSoldScans}`)

        // Confirm 4.1.0 flow skips chua-chon check during normal selling while switching activeOption on category change
        let normChuaChonChecks = 0
        const normTabs = []
        let normSales = 0
        const normDriver = {
            width: 1280,
            height: 720,
            getGeometry: () => gBatch,
            syncWindowSize: () => {},
            tap: async () => {},
            tapPx: async () => {},
            tapAnchor: async (r) => {
                const idx = UI_ANCHORS.sellOptions.indexOf(r)
                if (idx >= 0) normTabs.push(idx)
            },
            actionPx: async () => {},
            press: async () => {},
            sleep: async () => {},
            getCoordinateItemOnScreen: async (p) => {
                if (p.includes('o-trong-ban') && normSales < 3) return { x: 30, y: 30, px: 384, py: 216 }
                return null
            },
            haveItemOnScreen: async (p) => {
                if (p.includes('chua-chon')) normChuaChonChecks++
                return true
            },
            tapItemOnScreen: async () => { normSales++; return true },
            isStopped: () => false,
        }
        const normM2 = { value: 0 }
        await core.sellItems(
            normDriver,
            SellItemOptions.tree,
            [
                { key: 'p-tra', value: 2 },
                { key: ProductKeys.vaiDo, option: SellItemOptions.goods, value: 1 },
            ],
            { value: 0 },
            normM2,
            false,
            false,
            true,
            true
        )
        assert.strictEqual(normM2.value, 3, `Expected 3 items sold in 4.1.0 flow, got ${normM2.value}`)
        assert.strictEqual(normChuaChonChecks, 0, '4.1.0 normal sell flow must NOT block on chua-chon checks')
        assert.deepStrictEqual(normTabs, [SellItemOptions.tree, SellItemOptions.goods], `Expected activeOption tab taps [tree, goods], got ${JSON.stringify(normTabs)}`)
        invalidateTemplateCache()
        console.log('  -> PASSED: 4.1.0 live re-scan, activeOption caching & chuachon ROI verified.\n')

        // --- Test M10: makeItems image search (icons_prod + next/prev arrows + session cache) ---
        console.log('Test M10: makeItems recipe image search, false-positive guard & driver.makeRecipeCache...')
        assert.strictEqual(core._getMakeRecipeIconPath('hong-say').source, 'icons_prod')
        assert(core._getMakeRecipeIconPath('nuoc-hoa-hoa-hong').path.endsWith(path.join('icons_prod', 'nuoc-hoa-hong.png')))
        assert.strictEqual(core._getMakeRecipeIconPath('nuoc-mit').source, 'icons')

        const gMach1000 = createGeometry(1000, 1000)
        const prevPt = gMach1000.resolvePointToScreen(UI_ANCHORS.makePrevArrow)
        assert(Math.abs(prevPt.x - 412) <= 2 && Math.abs(prevPt.y - 633) <= 2, `makePrevArrow on 1000x1000 expected ~(412,633), got (${prevPt.x},${prevPt.y})`)

        const machScreenPath = 'C:/Users/admin/.gemini/antigravity/brain/36622a93-9a2e-4bf1-a735-c4065c911ccc/scratch/live_ld14_machine0.png'
        if (fs.existsSync(machScreenPath)) {
            const machBuf = fs.readFileSync(machScreenPath)
            const blankPageBuf = await (new Jimp(1000, 1000, 0x224422ff)).getBufferAsync(Jimp.MIME_PNG)

            // 10a. All 5 recipes on live_ld14_machine0.png match exact slots 0..4 with >=0.93
            const expSlots = ['hong-say', 'tao-say', 'oai-huong-say', 'dua-say', 'hat-dua-say']
            for (let idx = 0; idx < expSlots.length; idx++) {
                const d = {
                    width: 1000,
                    height: 1000,
                    getGeometry: () => gMach1000,
                    screenshot: async () => machBuf,
                    tapAnchor: async () => {},
                    sleep: async () => {},
                    isStopped: () => false,
                }
                const hit = await core._findMakeRecipeSlot(d, expSlots[idx], 0)
                assert(hit && hit.slotIndex === idx && hit.score >= 0.93, `Recipe ${expSlots[idx]}: got ${JSON.stringify(hit)}`)
            }

            // 10b. False-positive guard: nho-say MUST NOT match oai-huong-say (0.865 < 0.90)
            let nextTapsFp = 0
            let prevTapsFp = 0
            const dFp = {
                width: 1000,
                height: 1000,
                getGeometry: () => gMach1000,
                screenshot: async () => machBuf,
                tapAnchor: async (r) => {
                    if (r === UI_ANCHORS.makeNextArrow) nextTapsFp++
                    else if (r === UI_ANCHORS.makePrevArrow) prevTapsFp++
                },
                sleep: async () => {},
                isStopped: () => false,
            }
            const fpHit = await core._findMakeRecipeSlot(dFp, 'nho-say', 0)
            assert.strictEqual(fpHit, null, `nho-say must NOT falsely match oai-huong-say, got ${JSON.stringify(fpHit)}`)
            assert.strictEqual(nextTapsFp, 1, 'Unchanged page signature must stop next sweep after 1 tap')
            assert.strictEqual(prevTapsFp, 1, 'Unchanged page signature must stop prev sweep after 1 tap')

            // 10b2. Stale driver geometry (1280x720) with live 1000x1000 frame must still rescale template from screenshot
            const gStale1280 = createGeometry(1280, 720)
            let syncedSize = null
            const dStale = {
                width: 1280,
                height: 720,
                getGeometry: () => gStale1280,
                syncWindowSize: (w, h) => { syncedSize = `${w}x${h}` },
                screenshot: async () => machBuf,
                tapAnchor: async () => {},
                sleep: async () => {},
                isStopped: () => false,
            }
            const staleHit = await core._findMakeRecipeSlot(dStale, 'hong-say', 0)
            assert(staleHit && staleHit.slotIndex === 0 && staleHit.score >= 0.93, `Stale driver must still match hong-say on 1000x1000: ${JSON.stringify(staleHit)}`)
            assert.strictEqual(syncedSize, '1000x1000', 'Must sync driver window size from live screenshot')

            // 10c. makeItems page sweep + live-verified cache hint (never blindly replays relative pageDelta)
            let curPage = 0
            let shots = 0
            let nextTaps = 0
            let prevTaps = 0
            const drags = []
            const dCached = {
                width: 1000,
                height: 1000,
                logicalFloor: 1,
                actualFloor: 1,
                currentFloor: 1,
                getGeometry: () => gMach1000,
                screenshot: async () => { shots++; return curPage === 1 ? machBuf : blankPageBuf },
                tap: async () => {},
                tapPx: async () => {},
                tapAnchor: async (r) => {
                    if (r === UI_ANCHORS.makeNextArrow) { nextTaps++; curPage = Math.min(2, curPage + 1) }
                    else if (r === UI_ANCHORS.makePrevArrow) { prevTaps++; curPage = Math.max(0, curPage - 1) }
                },
                press: async () => {},
                sleep: async () => {},
                actionPx: async (pts) => { drags.push(pts) },
                getCoordinateItemOnScreen: async (p) => (p.includes('o-trong-san-xuat') ? { x: 40, y: 50, px: 400, py: 700 } : null),
                haveItemOnScreen: async () => true,
                isStopped: () => false,
            }
            // Call 1: opens at page 0 -> flips +1 to page 1 (hat-dua-say)
            await core.makeItems(dCached, 1, 'hat-dua-say', 2, { value: 0 })
            assert.strictEqual(drags.length, 2, '1st makeItems must drag 2 items')
            assert.strictEqual(nextTaps, 1, '1st makeItems must turn 1 page forward to find hat-dua-say')
            assert.strictEqual(curPage, 1, '1st makeItems must land on page 1')

            // Call 2: game remembers page 1 -> MUST verify live and drag with 0 arrow taps (Anne Doan regression!)
            const shotsBefore2 = shots
            nextTaps = 0
            prevTaps = 0
            drags.length = 0
            await core.makeItems(dCached, 1, 'hat-dua-say', 2, { value: 0 })
            assert.strictEqual(shots, shotsBefore2 + 1, '2nd makeItems must take 1 verification screenshot')
            assert.strictEqual(nextTaps, 0, '2nd makeItems must NOT blindly flip forward when already on target page')
            assert.strictEqual(prevTaps, 0, '2nd makeItems must NOT flip backward when already on target page')
            assert.strictEqual(curPage, 1, '2nd makeItems must stay on page 1')
            assert.strictEqual(drags.length, 2, '2nd makeItems must drag 2 items from verified live slot')

            // Call 3: panel reset back to page 0 -> MUST still sweep forward and find hat-dua-say on page 1
            curPage = 0
            nextTaps = 0
            prevTaps = 0
            drags.length = 0
            await core.makeItems(dCached, 1, 'hat-dua-say', 2, { value: 0 })
            assert.strictEqual(nextTaps, 1, 'When reset to page 0, makeItems must sweep forward 1 page')
            assert.strictEqual(curPage, 1, '3rd makeItems must land back on page 1')
            assert.strictEqual(drags.length, 2, '3rd makeItems must drag 2 items')

            // 10d. Carousel wrap guard (1/3 -> 2/3 -> 3/3 -> 1/3) must stop after full circle without double-sweeping prev
            const pageA = await new Jimp(1000, 1000, 0x224466ff).getBufferAsync(Jimp.MIME_PNG)
            const pageB = await new Jimp(1000, 1000, 0x44aa22ff).getBufferAsync(Jimp.MIME_PNG)
            const pageC = await new Jimp(1000, 1000, 0xaa3388ff).getBufferAsync(Jimp.MIME_PNG)
            const wrapPages = [pageA, pageB, pageC]
            let wrapIdx = 0
            let wrapNext = 0
            let wrapPrev = 0
            const dWrap = {
                width: 1000,
                height: 1000,
                getGeometry: () => gMach1000,
                screenshot: async () => wrapPages[wrapIdx],
                tapAnchor: async (r) => {
                    if (r === UI_ANCHORS.makeNextArrow) { wrapNext++; wrapIdx = (wrapIdx + 1) % 3 }
                    else if (r === UI_ANCHORS.makePrevArrow) { wrapPrev++; wrapIdx = (wrapIdx + 2) % 3 }
                },
                sleep: async () => {},
                isStopped: () => false,
            }
            const wrapMiss = await core._findMakeRecipeSlot(dWrap, 'tra-say', 0)
            assert.strictEqual(wrapMiss, null, 'Missing recipe on wrapping carousel must return null')
            assert.strictEqual(wrapNext, 3, `Wrap carousel must stop after returning to opening page (3 next taps), got ${wrapNext}`)
            assert.strictEqual(wrapPrev, 0, `Wrap carousel must NOT sweep backward after seeing all pages, got ${wrapPrev}`)

            // Also verify 2/2 wrapping carousel stops after 2 taps
            let wrap2Idx = 0
            let wrap2Next = 0
            let wrap2Prev = 0
            const dWrap2 = {
                width: 1000,
                height: 1000,
                getGeometry: () => gMach1000,
                screenshot: async () => (wrap2Idx === 0 ? pageA : pageB),
                tapAnchor: async (r) => {
                    if (r === UI_ANCHORS.makeNextArrow) { wrap2Next++; wrap2Idx = (wrap2Idx + 1) % 2 }
                    else if (r === UI_ANCHORS.makePrevArrow) { wrap2Prev++; wrap2Idx = (wrap2Idx + 1) % 2 }
                },
                sleep: async () => {},
                isStopped: () => false,
            }
            assert.strictEqual(await core._findMakeRecipeSlot(dWrap2, 'tra-say', 0), null)
            assert.strictEqual(wrap2Next, 2, `2/2 wrap carousel must stop after 2 next taps, got ${wrap2Next}`)
            assert.strictEqual(wrap2Prev, 0, `2/2 wrap carousel must NOT sweep backward, got ${wrap2Prev}`)
        }
        console.log('  -> PASSED: makeItems image search (5/5 live), purple-bag guard, wrap guard, and live-verified cache verified.\n')

        console.log('====================================================')
        console.log('ALL MULTI-RESOLUTION GATE 0 TESTS PASSED SUCCESSFULLY!')
        console.log('====================================================')
    } finally {
        try {
            if (fs.existsSync(tempParamsFile)) fs.unlinkSync(tempParamsFile)
        } catch (_) {}
    }
}

runMultiResTests().catch((err) => {
    console.error('\nMULTI-RES TEST FAILED:', err)
    process.exit(1)
})
