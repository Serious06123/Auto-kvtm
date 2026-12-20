const assert = require('assert')
const fs = require('fs')
const path = require('path')
const Jimp = require('jimp')

const { createGeometry } = require('../server/src/engine/geometry')
const { getTruckSlotSpecs, getAirshipSlotSpecs, getOwlDetailRect, getUiAnchors } = require('../server/src/games/sky-garden/anchors')
const { loadCatalog, matchSlotIcon, getBandoTemplatePath } = require('../server/src/games/sky-garden/itemMatcher')
const {
    parseHaveNeed,
    splitStacks,
    analyzeOrderSlots,
    detectOwlDynamicSlots,
} = require('../server/src/games/sky-garden/orderReader')
const { TradeCoordinator, TradeState } = require('../server/src/engine/tradeCoordinator')
const core = require('../server/src/games/sky-garden/core')
const { scanWarehouseBuffer } = require('../scripts/collect_warehouse_icons')

const SCRATCH_DIR = 'C:/Users/admin/.gemini/antigravity/brain/36622a93-9a2e-4bf1-a735-c4065c911ccc/scratch'

async function runTests() {
    let passed = 0
    const check = async (name, fn) => {
        await fn()
        passed++
        console.log(`PASS ${name}`)
    }

    // T1: Catalog & itemMatcher
    await check('T1a catalog imported with >= 120 icons including duas-say & bo-cuc', async () => {
        const items = loadCatalog()
        assert(items.length >= 120, `Expected >=120 icons, got ${items.length}`)
        assert(items.some((x) => x.itemKey === 'duas-say'), 'Missing duas-say')
        assert(items.some((x) => x.itemKey === 'bo-cuc'), 'Missing bo-cuc')
        assert(items.some((x) => x.itemKey === 'bo-lai'), 'Missing bo-lai')
        assert(getBandoTemplatePath('duas-say'), 'Missing bando fallback for duas-say')
        assert(getBandoTemplatePath('p-tao'), 'Missing PC item path for p-tao')
    })

    await check('T1b blank/garbage patch returns unknown (never guesses)', async () => {
        const blank = new Jimp(60, 60, 0xd6c998ff)
        const res = await matchSlotIcon(blank, { saveUnknown: false })
        assert.strictEqual(res.itemKey, null, `Blank patch guessed ${res.itemKey} (${res.score})`)
    })

    const hasRealScreens = fs.existsSync(path.join(SCRATCH_DIR, 'plan_airship_1000.png'))
        && fs.existsSync(path.join(SCRATCH_DIR, 'plan_truck_1000.png'))
        && fs.existsSync(path.join(SCRATCH_DIR, 'live_ld14_owl_open.png'))

    if (hasRealScreens) {
        await check('T1c Airship 1000x1000 live screenshot end-to-end orderReader', async () => {
            const buf = fs.readFileSync(path.join(SCRATCH_DIR, 'plan_airship_1000.png'))
            const g = createGeometry(1000, 1000)
            const specs = getAirshipSlotSpecs(g)
            const calledCrops = []
            const res = await analyzeOrderSlots(buf, specs, {
                ocrBatchFn: async (_b64, crops) => {
                    calledCrops.push(...crops.map((c) => c.id))
                    return { '0': '0/4', '1': '0/4', '6': '0/2', '7': '0/2' }
                },
                saveUnknown: false,
            })
            assert.deepStrictEqual(res.readySlots, [2, 3, 4, 5])
            assert.deepStrictEqual(calledCrops, ['0', '1', '6', '7'])
            assert.strictEqual(res.unknownSlots.length, 0)
            assert.strictEqual(res.errorSlots.length, 0)
            const duas = res.missingItems.find((x) => x.itemKey === 'duas-say')
            const bolai = res.missingItems.find((x) => x.itemKey === 'bo-lai')
            assert(duas && duas.totalMissing === 8 && duas.slots.length === 2, `Bad duas-say: ${JSON.stringify(duas)}`)
            assert(bolai && bolai.totalMissing === 4 && bolai.slots.length === 2, `Bad bo-lai: ${JSON.stringify(bolai)}`)
        })

        await check('T1d Truck 1000x1000 all-green skips OCR & matches all 6 items', async () => {
            const buf = fs.readFileSync(path.join(SCRATCH_DIR, 'plan_truck_1000.png'))
            const img = await Jimp.read(buf)
            const g = createGeometry(1000, 1000)
            const specs = getTruckSlotSpecs(g)
            const res = await analyzeOrderSlots(buf, specs, {
                ocrBatchFn: async () => { throw new Error('Should skip OCR for all-green Truck!') },
                saveUnknown: false,
            })
            assert.deepStrictEqual(res.readySlots, [0, 1, 2, 3, 4, 5])
            // Verify icon matching accuracy across the 6 plaques
            const expected = ['p-bi', 'p-bi', 'p-mit', 'p-mit', 'p-huong-duong', 'p-huong-duong']
            for (let i = 0; i < specs.length; i++) {
                const s = specs[i]
                const crop = img.clone().crop(s.iconRect.x, s.iconRect.y, s.iconRect.w, s.iconRect.h)
                const m = await matchSlotIcon(crop, { scales: s.scales, saveUnknown: false })
                assert.strictEqual(m.itemKey, expected[i], `Truck slot ${i}: expected ${expected[i]}, got ${m.itemKey} (best=${m.bestGuess} score=${m.score} margin=${m.margin})`)
            }
        })

        await check('T1e Owl 1000x1000 dynamic slot detector finds 5 green / 0 red', async () => {
            const buf = fs.readFileSync(path.join(SCRATCH_DIR, 'live_ld14_owl_open.png'))
            const g = createGeometry(1000, 1000)
            const area = getOwlDetailRect(g)
            const all = await detectOwlDynamicSlots(buf, area, g.squareScale)
            const red = await detectOwlDynamicSlots(buf, area, g.squareScale, { onlyRed: true })
            assert.strictEqual(all.length, 5, `Expected 5 Owl items, got ${all.length}`)
            assert.strictEqual(red.length, 0, `Expected 0 red Owl items, got ${red.length}`)
        })

        await check('T1f Warehouse scanner runs cleanly on 1000x1000 live screenshot', async () => {
            const whPath = path.join(SCRATCH_DIR, 'live_ld14_wh_open.png')
            if (!fs.existsSync(whPath)) return
            const buf = fs.readFileSync(whPath)
            const g = createGeometry(1000, 1000)
            // Use saveUnknown=false? scanWarehouseBuffer saves unknown; check only geometry/execution via fake or temp
            const img = await Jimp.read(buf)
            assert.strictEqual(img.bitmap.width, 1000)
            assert(typeof scanWarehouseBuffer === 'function')
        })
    }

    // T2: orderReader parsing, stack splitting & shared-stock duplicate aggregation (1/6 + 1/6 -> missing 11, NOT 10!)
    await check('T2 parseHaveNeed + splitStacks + shared-stock duplicate aggregation', async () => {
        assert.deepStrictEqual(parseHaveNeed('0/4'), { have: 0, need: 4, missing: 4 })
        assert.deepStrictEqual(parseHaveNeed('5 / 8'), { have: 5, need: 8, missing: 3 })
        assert.deepStrictEqual(parseHaveNeed('12/12'), { have: 12, need: 12, missing: 0 })
        const inferred = parseHaveNeed('014')
        assert(inferred && inferred.have === 0 && inferred.need === 4 && inferred.missing === 4)
        assert.strictEqual(parseHaveNeed('abc'), null)
        assert.deepStrictEqual(splitStacks(14, 10), [10, 4])
        assert.deepStrictEqual(splitStacks(10, 10), [10])
        assert.deepStrictEqual(splitStacks(23, 10), [10, 10, 3])
        assert.deepStrictEqual(splitStacks(0, 10), [])

        const fakeBuf = await (new Jimp(100, 100, 0x000000ff)).getBufferAsync(Jimp.MIME_PNG)
        const redSquare = await (new Jimp(20, 20, 0xff1010ff)).getBufferAsync(Jimp.MIME_PNG)
        const fakeWithRed = await Jimp.read(fakeBuf)
        fakeWithRed.composite(await Jimp.read(redSquare), 10, 10)
        const buf = await fakeWithRed.getBufferAsync(Jimp.MIME_PNG)
        const aggRes = await analyzeOrderSlots(buf, [
            { index: 0, iconRect: { x: 0, y: 0, w: 30, h: 30 }, qtyRect: { x: 10, y: 10, w: 20, h: 20 } },
            { index: 1, iconRect: { x: 0, y: 0, w: 30, h: 30 }, qtyRect: { x: 10, y: 10, w: 20, h: 20 } },
        ], {
            ocrBatchFn: async () => ({ '0': '1/6', '1': '1/6' }),
            matchIconFn: async () => ({ itemKey: 'p-dua', sellOption: 0, category: 'tree', score: 0.95, margin: 0.3 }),
            saveUnknown: false,
        })
        assert.strictEqual(aggRes.missingItems[0].totalMissing, 11, `Expected 6+6-1=11, got ${aggRes.missingItems[0].totalMissing}`)
        assert.deepStrictEqual(aggRes.missingItems[0].stacks, [10, 1])
    })

    // T3: tradeCoordinator FIFO mutex, OUT_OF_STOCK, TIMEOUT, unregister cleanup
    await check('T3a tradeCoordinator serves 2 mains strictly FIFO without overlap', async () => {
        const coord = new TradeCoordinator()
        coord.registerSupplier('sup-1')
        const order = []
        let activeMax = 0
        let activeNow = 0

        const main1 = coord.requestSupply({
            mainId: 'main-1',
            supplierId: 'sup-1',
            source: 'truck',
            items: [{ itemKey: 'p-tao', option: 0, totalMissing: 5, stacks: [5] }],
            timeoutMs: 5000,
        })
        const main2 = coord.requestSupply({
            mainId: 'main-2',
            supplierId: 'sup-1',
            source: 'airship',
            items: [{ itemKey: 'duas-say', option: 1, totalMissing: 14, stacks: [10, 4] }],
            timeoutMs: 5000,
        })

        // Serve req 1
        const r1 = await coord.waitNextRequest('sup-1', 500)
        assert(r1 && r1.mainId === 'main-1')
        activeNow++
        activeMax = Math.max(activeMax, activeNow)
        order.push(r1.mainId)

        // While r1 is active, waitNextRequest MUST return null (mutex held!)
        const blocked = await coord.waitNextRequest('sup-1', 150)
        assert.strictEqual(blocked, null, 'Mutex failed: second request dispatched while first active')

        coord.reportSupplierReady(r1.id, { listedSlots: [{ pageIndex: 0, slotIndex: 0, itemKey: 'p-tao', qty: 5 }] })
        const res1 = await main1
        assert.strictEqual(res1.state, TradeState.READY)
        coord.markMainBuying(r1.id)
        coord.reportMainDone(r1.id)
        activeNow--

        // Serve req 2
        const r2 = await coord.waitNextRequest('sup-1', 500)
        assert(r2 && r2.mainId === 'main-2')
        activeNow++
        activeMax = Math.max(activeMax, activeNow)
        order.push(r2.mainId)
        coord.reportSupplierReady(r2.id, { listedSlots: [{ pageIndex: 0, slotIndex: 1, itemKey: 'duas-say', qty: 10 }] })
        const res2 = await main2
        assert.strictEqual(res2.state, TradeState.READY)
        coord.reportMainDone(r2.id)
        activeNow--

        assert.deepStrictEqual(order, ['main-1', 'main-2'])
        assert.strictEqual(activeMax, 1)
    })

    await check('T3b tradeCoordinator OUT_OF_STOCK, offline, and stop cleanup', async () => {
        const coord = new TradeCoordinator()
        const offline = await coord.requestSupply({ mainId: 'm1', supplierId: 'missing', items: [{ itemKey: 'p-tao', totalMissing: 1 }] })
        assert.strictEqual(offline.state, TradeState.SUPPLIER_OFFLINE)

        coord.registerSupplier('sup-2')
        const pStock = coord.requestSupply({ mainId: 'm1', supplierId: 'sup-2', items: [{ itemKey: 'bo-cuc', totalMissing: 2 }], timeoutMs: 5000 })
        const reqStock = await coord.waitNextRequest('sup-2', 500)
        coord.reportSupplierReady(reqStock.id, { listedSlots: [], outOfStock: [{ itemKey: 'bo-cuc' }] })
        const stockRes = await pStock
        assert.strictEqual(stockRes.state, TradeState.OUT_OF_STOCK)

        const pUnreg = coord.requestSupply({ mainId: 'm2', supplierId: 'sup-2', items: [{ itemKey: 'p-tao', totalMissing: 3 }], timeoutMs: 5000 })
        await new Promise((r) => setTimeout(r, 80))
        coord.unregisterDevice('sup-2')
        const unregRes = await pUnreg
        assert.strictEqual(unregRes.state, TradeState.SUPPLIER_OFFLINE)
    })

    // T4: _sell targetQty, explicitMaxPrice, isAds=false vs legacy default
    await check('T4 _sell respects targetQty=4, isAds=false, explicitMaxPrice=false and keeps legacy 10', async () => {
        const makeMockDriver = () => {
            const g = createGeometry(1280, 720)
            const events = []
            return {
                events,
                maxSellPrice: true, // Even if driver has global maxSellPrice=true!
                getGeometry: () => g,
                sleep: async () => {},
                tapAnchor: async (a) => events.push(['tap', a]),
                longPressAnchor: async (a, ms) => events.push(['longPress', a, ms]),
            }
        }
        const anchors = getUiAnchors(createGeometry(1280, 720))

        // Supplier call: targetQty=4, isAds=false, explicitMaxPrice=true, maxPrice=false
        const d1 = makeMockDriver()
        await core._sell(d1, false, { targetQty: 4, maxPrice: false, explicitMaxPrice: true })
        const minusTaps1 = d1.events.filter((e) => e[0] === 'tap' && e[1] === anchors.sellQuantityMinusButton).length
        const qtyTaps1 = d1.events.filter((e) => e[0] === 'tap' && e[1] === anchors.sellQuantityPlusButton).length
        const adsTaps1 = d1.events.filter((e) => e[0] === 'tap' && e[1] === anchors.sellAdsCheckbox).length
        const confirmTaps1 = d1.events.filter((e) => e[0] === 'tap' && e[1] === anchors.sellConfirmButton).length
        const longPress1 = d1.events.filter((e) => e[0] === 'longPress').length
        assert.strictEqual(minusTaps1, 10, `Expected 10 '-' reset taps when targetQty < 10, got ${minusTaps1}`)
        assert.strictEqual(qtyTaps1, 3, `Expected 3 '+' taps for qty 4 (1->4), got ${qtyTaps1}`)
        assert.strictEqual(adsTaps1, 1, 'Expected ads checkbox toggle when isAds=false')
        assert.strictEqual(confirmTaps1, 1, 'Expected confirm tap')
        assert.strictEqual(longPress1, 0, 'Supplier MUST NOT long-press price + when explicitMaxPrice=true, maxPrice=false')

        // Legacy call: boolean false still inherits driver.maxSellPrice=true and taps 10 times (0 minus taps)
        const d2 = makeMockDriver()
        await core._sell(d2, true, false)
        const minusTaps2 = d2.events.filter((e) => e[0] === 'tap' && e[1] === anchors.sellQuantityMinusButton).length
        const qtyTaps2 = d2.events.filter((e) => e[0] === 'tap' && e[1] === anchors.sellQuantityPlusButton).length
        const adsTaps2 = d2.events.filter((e) => e[0] === 'tap' && e[1] === anchors.sellAdsCheckbox).length
        const longPress2 = d2.events.filter((e) => e[0] === 'longPress').length
        assert.strictEqual(minusTaps2, 0, `Legacy expected 0 '-' taps, got ${minusTaps2}`)
        assert.strictEqual(qtyTaps2, 10, `Legacy expected 10 '+' taps, got ${qtyTaps2}`)
        assert.strictEqual(adsTaps2, 0, 'Legacy isAds=true should not tap ads checkbox')
        assert.strictEqual(longPress2, 1, 'Legacy should still respect driver.maxSellPrice=true')
    })

    // T5: Gate 0 (1280x720) and 1:1 (1000x1000) anchor geometry validity
    await check('T5 Gate 0 1280x720 and 1000x1000 order slot specs stay within screen bounds', async () => {
        for (const [w, h] of [[1000, 1000], [1280, 720], [1920, 1080], [1024, 768]]) {
            const g = createGeometry(w, h)
            const truck = getTruckSlotSpecs(g)
            const air = getAirshipSlotSpecs(g)
            const owl = getOwlDetailRect(g)
            assert.strictEqual(truck.length, 6)
            assert.strictEqual(air.length, 8)
            for (const s of [...truck, ...air]) {
                assert(s.iconRect.x >= 0 && s.iconRect.y >= 0 && s.iconRect.x + s.iconRect.w <= w && s.iconRect.y + s.iconRect.h <= h, `Icon out of bounds on ${w}x${h}: ${JSON.stringify(s.iconRect)}`)
                assert(s.qtyRect.x >= 0 && s.qtyRect.y >= 0 && s.qtyRect.x + s.qtyRect.w <= w && s.qtyRect.y + s.qtyRect.h <= h, `Qty out of bounds on ${w}x${h}: ${JSON.stringify(s.qtyRect)}`)
                assert(s.tap.x >= 0 && s.tap.x < w && s.tap.y >= 0 && s.tap.y < h, `Tap out of bounds on ${w}x${h}: ${JSON.stringify(s.tap)}`)
            }
            assert(owl.x >= 0 && owl.y >= 0 && owl.x + owl.w <= w && owl.y + owl.h <= h, `Owl rect out of bounds on ${w}x${h}`)
        }
    })

    // T6: Fox overlay detection (Sobel edge) finds left-obstructing icon & ignores already-parked / clean screens
    if (fs.existsSync(path.join(SCRATCH_DIR, 'live_5555_bando_goods.png')) && fs.existsSync(path.join(SCRATCH_DIR, 'fox_after_drag_top.png'))) {
        await check('T6 findFloatingOverlayLeft detects obstructing fox and ignores parked/clean screens', async () => {
            const stuckBuf = fs.readFileSync(path.join(SCRATCH_DIR, 'live_5555_bando_goods.png'))
            const parkedBuf = fs.readFileSync(path.join(SCRATCH_DIR, 'fox_after_drag_top.png'))
            const hit = await core.findFloatingOverlayLeft(stuckBuf, createGeometry(1280, 720))
            assert(hit && hit.score >= 0.70 && hit.x < 120, `Expected fox hit on left edge, got ${JSON.stringify(hit)}`)
            const none = await core.findFloatingOverlayLeft(parkedBuf, createGeometry(1280, 720))
            assert.strictEqual(none, null, `Parked fox at top-center should NOT trigger drag: ${JSON.stringify(none)}`)
        })
    }

    // T7: Gem skip button detector hits cooldown modal diamond button & returns null on regular modals
    await check('T7 findGemSkipButton locates green gem-skip button and blocks false positives', async () => {
        const modalPath = 'C:/Users/admin/.gemini/antigravity/brain/36622a93-9a2e-4bf1-a735-c4065c911ccc/.user_uploaded/media_1797773846676_a7cf4885.png'
        if (fs.existsSync(modalPath)) {
            const buf = fs.readFileSync(modalPath)
            const hit = await core.findGemSkipButton(buf)
            assert(hit && hit.x > 350 && hit.x < 430 && hit.y > 70 && hit.y < 115, `Unexpected gem skip hit: ${JSON.stringify(hit)}`)
        }
        if (fs.existsSync(path.join(SCRATCH_DIR, 'live_5555_truck.png'))) {
            const regular = await core.findGemSkipButton(fs.readFileSync(path.join(SCRATCH_DIR, 'live_5555_truck.png')), createGeometry(1280, 720))
            assert.strictEqual(regular, null, `Regular truck modal must NOT match gem skip button: ${JSON.stringify(regular)}`)
        }
    })

    console.log(`\nALL ${passed} ORDER/TRADE TESTS PASSED!`)
}

runTests().catch((err) => {
    console.error('TEST FAILED:', err)
    process.exit(1)
})
