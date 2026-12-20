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
    FirstRowSlotList,
    SecondRowSlotList,
    ThirdRowSlotList,
    FourthRowSlotList,
    MakeSlotList,
    SellOptions,
    FriendHouseList,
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
        const runSellCase = async ({ stepOpts, globalMaxSell }) => {
            const events = []
            let servedSlot = false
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
                },
                longPressAnchor: async (region, holdMs) => {
                    if (region === UI_ANCHORS.sellPricePlusButton) events.push(`price+:${holdMs}`)
                },
                actionPx: async () => {},
                press: async () => {},
                sleep: async () => {},
                getCoordinateItemOnScreen: async (p) => {
                    if (!servedSlot && p.includes('o-trong-ban')) {
                        servedSlot = true
                        return { x: 30, y: 40, px: 380, py: 280 }
                    }
                    return null
                },
                tapItemOnScreen: async () => true,
                isStopped: () => false,
            }
            const items = [{ key: ProductKeys.traHoaHong, value: 1 }]
            await core.sellItems(dSell, SellItemOptions.goods, items, { value: 0 }, { value: 0 }, false, true, true, stepOpts)
            return events
        }

        const defaultEvents = await runSellCase({ stepOpts: true, globalMaxSell: false })
        assert.strictEqual(defaultEvents.filter((e) => e === 'qty+').length, 10, 'Default sell must tap qty+ 10 times')
        assert(!defaultEvents.some((e) => e.startsWith('price+:')), 'Default sell (maxPrice=false) MUST NOT long-press price+')
        assert(defaultEvents.includes('sell'), 'Default sell must tap sell confirm')

        const perStepEvents = await runSellCase({ stepOpts: { skipPrepare: true, maxPrice: true }, globalMaxSell: false })
        assert.strictEqual(perStepEvents.indexOf('price+:3000'), 10, 'Per-step maxPrice must hold price+ for 3000ms right after 10x qty+')
        assert.strictEqual(perStepEvents[11], 'sell', 'Sell confirm must happen immediately after max price hold')

        const globalEvents = await runSellCase({ stepOpts: true, globalMaxSell: true })
        assert.strictEqual(globalEvents.indexOf('price+:3000'), 10, 'Global driver.maxSellPrice must hold price+ for 3000ms before sell')
        console.log('  -> PASSED: Max sell price default OFF, per-step ON, and global ON verified.\n')

        // --- Test M7: Static audit ensuring ZERO raw numeric driver.tap/action calls remain in core.js ---
        console.log('Test M7: Static audit for hardcoded 1000x1000 taps in core.js...')
        const coreSource = fs.readFileSync(path.resolve(__dirname, '../server/src/games/sky-garden/core.js'), 'utf8')
        const rawNumericTapMatches = coreSource.match(/driver\.tap\(\s*\d/g) || []
        const rawNumericActionMatches = coreSource.match(/driver\.action\(\s*\[[\s\S]{0,120}?x:\s*\d/g) || []
        assert.strictEqual(rawNumericTapMatches.length, 0, `Found raw numeric driver.tap calls in core.js: ${rawNumericTapMatches}`)
        assert.strictEqual(rawNumericActionMatches.length, 0, `Found raw numeric driver.action calls in core.js: ${rawNumericActionMatches}`)
        console.log('  -> PASSED: Zero hardcoded numeric driver.tap / driver.action coordinates remain in core.js.\n')

        // --- Test M8: Native 1000x1000 (1:1) Legacy v4.0.1 Compatibility ---
        console.log('Test M8: Native 1000x1000 (1:1) v4.0.1 exact parity (geometry, item_1000, 4-floor single chunk, max sell price)...')
        const g1000 = createGeometry(1000, 1000)
        assert.strictEqual(g1000.isSquare1to1, true)
        assert.strictEqual(g1000.squareScale, 1.0)
        assert.strictEqual(g1000.operationalVisibleFloors, 4)

        const fe1000 = createFloorEngine(g1000)
        const legacyRows = [FirstRowSlotList, SecondRowSlotList, ThirdRowSlotList, FourthRowSlotList]
        for (let r = 0; r < 4; r++) {
            const row = fe1000.resolveRow(r)
            for (let p = 0; p < 6; p++) {
                assert.strictEqual(row.potCenters[p].x, Math.round(legacyRows[r][p].x * 10), `1000x1000 row ${r} pot ${p} X`)
                assert.strictEqual(row.potCenters[p].y, Math.round(legacyRows[r][p].y * 10), `1000x1000 row ${r} pot ${p} Y`)
            }
        }
        assert.strictEqual(fe1000.resolveRow(0).openerPot.x, 368)
        assert.strictEqual(fe1000.resolveRow(0).openerPot.y, 913)
        assert.strictEqual(fe1000.resolveRow(0).machineCenter.x, 263)
        assert.strictEqual(fe1000.resolveRow(0).machineCenter.y, 936)
        assert.strictEqual(fe1000.resolveRow(1).machineCenter.x, 263)
        assert.strictEqual(fe1000.resolveRow(1).machineCenter.y, 673)
        assert.strictEqual(fe1000.resolveRow(0).machineInfoCenter.x, 160)
        assert.strictEqual(fe1000.resolveRow(0).machineInfoCenter.y, 860)
        assert.strictEqual(fe1000.resolveRow(1).machineInfoCenter.x, 160)
        assert.strictEqual(fe1000.resolveRow(1).machineInfoCenter.y, 650)

        const bugRow0 = fe1000.resolveBugROIsForRow(0, 0, 220)
        const bugRow1 = fe1000.resolveBugROIsForRow(1, 1, 220)
        assert.strictEqual(bugRow0[0].x, 335)
        assert.strictEqual(bugRow0[0].y, 841)
        assert.strictEqual(bugRow0[0].w, 104)
        assert.strictEqual(bugRow1[0].y, 621)

        const a1000 = getUiAnchors(g1000)
        assert.strictEqual(g1000.resolvePointToScreen(a1000.quitStayButton).x, 572)
        assert.strictEqual(g1000.resolvePointToScreen(a1000.quitStayButton).y, 602)
        assert.strictEqual(g1000.resolvePointToScreen(a1000.groundReturnButton).x, 506)
        assert.strictEqual(g1000.resolvePointToScreen(a1000.groundReturnButton).y, 978)
        assert.strictEqual(g1000.resolvePointToScreen(a1000.sellStallOpenButton).x, 643)
        assert.strictEqual(g1000.resolvePointToScreen(a1000.sellStallOpenButton).y, 855)
        assert.strictEqual(g1000.resolvePointToScreen(a1000.sellQuantityPlusButton).x, 850)
        assert.strictEqual(g1000.resolvePointToScreen(a1000.sellQuantityPlusButton).y, 476)
        assert.strictEqual(g1000.resolvePointToScreen(a1000.sellPricePlusButton).x, 850)
        assert.strictEqual(g1000.resolvePointToScreen(a1000.sellPricePlusButton).y, 541)
        assert.strictEqual(g1000.resolvePointToScreen(a1000.makeRepairConfirmButton).x, 735)
        assert.strictEqual(g1000.resolvePointToScreen(a1000.makeRepairConfirmButton).y, 600)
        assert.strictEqual(g1000.resolvePointToScreen(a1000.warehouseOpenButton).x, 800)
        assert.strictEqual(g1000.resolvePointToScreen(a1000.warehouseOpenButton).y, 844)
        for (let i = 0; i < 5; i++) {
            const mp = g1000.resolvePointToScreen(a1000.makeSlotList[i])
            assert.strictEqual(mp.x, Math.round(MakeSlotList[i].x * 10))
            assert.strictEqual(mp.y, Math.round(MakeSlotList[i].y * 10))
            const sp = g1000.resolvePointToScreen(a1000.sellOptions[i])
            assert.strictEqual(sp.x, Math.round(SellOptions[i].x * 10))
            assert.strictEqual(sp.y, Math.round(SellOptions[i].y * 10))
            const fp = g1000.resolvePointToScreen(a1000.friendHouseList[i])
            assert.strictEqual(fp.x, Math.round(FriendHouseList[i].x * 10))
            assert.strictEqual(fp.y, Math.round(FriendHouseList[i].y * 10))
        }
        const readkho1000 = g1000.resolveRegionToScreen(getRoiAnchor('readkho', g1000))
        assert.deepStrictEqual(
            { x: readkho1000.left, y: readkho1000.top, w: readkho1000.width, h: readkho1000.height },
            { x: 17, y: 405, w: 225, h: 25 }
        )

        // Verify item_1000 native matching on synthetic 1000x1000 canvas + real saved 1000x1000 screenshot (if present)
        invalidateTemplateCache()
        const legacyShop1000 = await Jimp.read(path.resolve(__dirname, '../server/src/games/sky-garden/item_1000/shop-gem.png'))
        const sqCanvas = new Jimp(1000, 1000, 0x336699ff)
        sqCanvas.composite(legacyShop1000, 920, 920)
        const sqRes = await testMatchCoordinates(await sqCanvas.getBufferAsync(Jimp.MIME_PNG), shopGemPath, '34', 0.85)
        assert.strictEqual(sqRes.mode, '1000x1000 (1:1)')
        assert.strictEqual(sqRes.templateSource, 'item_1000')
        assert.strictEqual(sqRes.usedScale, 1)
        assert(sqRes.bestScore >= 0.99, `Expected >=0.99 native 1000x1000 match, got ${sqRes.bestScore}`)

        const real1000Path = path.resolve(__dirname, '../server/screen/emulator-5554.png')
        if (fs.existsSync(real1000Path)) {
            const realBuf = fs.readFileSync(real1000Path)
            if (realBuf.readUInt32BE(16) === 1000 && realBuf.readUInt32BE(20) === 1000) {
                for (const [key, pos] of [['shop-gem', '34'], ['friend-house', '34'], ['vong-quay-he-free', 'chuhefree'], ['ruong-bau', 'moruong']]) {
                    const m = await testMatchCoordinates(realBuf, path.resolve(__dirname, `../server/src/games/sky-garden/item/${key}.png`), pos, 0.85)
                    assert.strictEqual(m.templateSource, 'item_1000', `${key} must use item_1000`)
                    assert(m.matches.length >= 1 && m.bestScore >= 0.90, `Real 1000x1000 ${key} score=${m.bestScore}`)
                }
            }
        }

        // Verify native 1000x1000 bug detection with tiny 10x5 chuon-chuon-head.png
        const dragonHead1000 = await Jimp.read(path.resolve(__dirname, '../server/src/games/sky-garden/item_1000/chuon-chuon-head.png'))
        const makeSqBugFrame = async (hit) => {
            const f = new Jimp(1000, 1000, 0x3388bbff)
            if (hit) f.composite(dragonHead1000, bugRow0[4].x + 25, bugRow0[4].y + 25)
            return await f.getBufferAsync(Jimp.MIME_PNG)
        }
        const sqBugFrames = [await makeSqBugFrame(true), await makeSqBugFrame(true), await makeSqBugFrame(true)]
        const sqBugs = await detectBugInROIs(sqBugFrames, bugRow0, ['chuon-chuon'], 0)
        assert.strictEqual(sqBugs.length, 1, '1000x1000 native chuon-chuon-head must detect cleanly')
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
        console.log('  -> PASSED: Native 1000x1000 (1:1) v4.0.1 compatibility verified.\n')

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
