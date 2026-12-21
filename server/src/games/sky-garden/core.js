const { KeyCode, SwipeDirection } = require('../../engine/webdriverio')
const { sanitizeDeviceId } = require('../../engine/adb')
const { detectBugInROIs, findCoordinates } = require('../../engine/image')
const { createGeometry, createFloorEngine } = require('../../engine/geometry')
const { getRoiAnchor, getUiAnchors, getTruckSlotSpecs, getAirshipSlotSpecs, getOwlDetailRect, getAirshipShelfRect } = require('./anchors')
const tradeCoordinator = require('../../engine/tradeCoordinator')
const { TradeState } = require('../../engine/tradeCoordinator')
const { analyzeOrderSlots, detectOwlDynamicSlots, detectAirshipDynamicSlots } = require('./orderReader')
const { getBandoTemplatePath } = require('./itemMatcher')
const Jimp = require('jimp')
const { cv } = require('opencv-wasm')
const fs = require('fs')
const {
    DelayTime,
    ItemKeys,
    SellItemOptions,
    SlotPositions,
} = require('./const')

const { resolve } = require('path')
const { P } = require('../../services/params')
const { sendAlert } = require('../../services/notify')
const stats = require('../../services/stats')

// ===== Multi-resolution geometry & compatibility helpers =====

const _getGeometry = (driver) => {
    if (driver && typeof driver.getGeometry === 'function') {
        return driver.getGeometry()
    }
    const w = driver && driver.width > 0 ? driver.width : 1000
    const h = driver && driver.height > 0 ? driver.height : 1000
    return createGeometry(w, h)
}

const _getFloorEngine = (driver) => {
    const g = _getGeometry(driver)
    return createFloorEngine(g)
}

const _getAnchors = (driver) => {
    return getUiAnchors(_getGeometry(driver))
}

const _getVisibleFloors = (driver) => {
    const override = Math.round(Number(P('scroll.maxVisibleFloorsOverride')) || 0)
    if (override >= 2 && override <= 4) return override
    return _getGeometry(driver).operationalVisibleFloors
}

const _tapAnchor = async (driver, region) => {
    if (driver && typeof driver.tapAnchor === 'function') {
        return await driver.tapAnchor(region)
    }
    const g = _getGeometry(driver)
    const pt = g.resolvePointToScreen(region)
    await driver.tap(pt.xPct, pt.yPct)
    return pt
}

const _longPressAnchor = async (driver, region, durationMs = 3000) => {
    if (driver && typeof driver.longPressAnchor === 'function') {
        return await driver.longPressAnchor(region, durationMs)
    }
    const g = _getGeometry(driver)
    const pt = g.resolvePointToScreen(region)
    if (driver && typeof driver.longPressPx === 'function') {
        await driver.longPressPx(pt.x, pt.y, durationMs)
        return pt
    }
    if (driver && typeof driver.action === 'function') {
        await driver.action([
            { duration: 0, x: pt.xPct, y: pt.yPct },
            { duration: Math.max(200, Math.round(Number(durationMs) || 3000)), x: pt.xPct, y: pt.yPct },
        ])
    } else if (driver && typeof driver.tap === 'function') {
        await driver.tap(pt.xPct, pt.yPct)
    }
    return pt
}

const _tapPx = async (driver, px, py) => {
    if (driver && typeof driver.tapPx === 'function') {
        return await driver.tapPx(px, py)
    }
    const g = _getGeometry(driver)
    await driver.tap((px / g.rawWidth) * 100, (py / g.rawHeight) * 100)
}

const _tapCoord = async (driver, coord) => {
    if (!coord) return
    if (driver && typeof driver.tapPx === 'function' && Number.isFinite(coord.px) && Number.isFinite(coord.py)) {
        await driver.tapPx(coord.px, coord.py)
    } else {
        await driver.tap(coord.x, coord.y)
    }
}

const _coordToPx = (driver, coord) => {
    const g = _getGeometry(driver)
    if (coord && Number.isFinite(coord.px) && Number.isFinite(coord.py)) {
        return { x: coord.px, y: coord.py }
    }
    return {
        x: Math.round(((Number(coord?.x) || 0) / 100) * g.rawWidth),
        y: Math.round(((Number(coord?.y) || 0) / 100) * g.rawHeight),
    }
}

const _actionPx = async (driver, pxPoints) => {
    if (driver && typeof driver.actionPx === 'function') {
        return await driver.actionPx(pxPoints)
    }
    const g = _getGeometry(driver)
    const pctPoints = pxPoints.map((p) => ({
        duration: p.duration,
        x: (p.x / g.rawWidth) * 100,
        y: (p.y / g.rawHeight) * 100,
    }))
    return await driver.action(pctPoints)
}

const _resetFloorTracking = (driver) => {
    driver.currentFloor = 0
    driver.logicalFloor = 0
    driver.actualFloor = 0
}

const _scrollFloorsPhysical = async (driver, deltaFloors) => {
    const delta = Math.round(Number(deltaFloors) || 0)
    if (delta === 0) return
    const goingUp = delta > 0
    const steps = Math.abs(delta)

    // Vuốt từng tầng một theo đúng cơ chế cũ của KVTM (gộp 2 tầng vào 1 cú vuốt dài sẽ bị game fling nhảy vọt 5-6 tầng)
    for (let i = 0; i < steps; i++) {
        if (driver.isStopped && driver.isStopped()) return
        if (goingUp) {
            await driver.swipe(
                { x: 50, y: 50 },
                { x: 50, y: 50 + P('scroll.upDistance') },
                SwipeDirection.DOWN,
                { scaleSpeed: false }
            )
            driver.actualFloor = (driver.actualFloor || 0) + 1
        } else {
            await driver.swipe(
                { x: 50, y: 50 },
                { x: 50, y: 50 - P('scroll.downDistance') },
                SwipeDirection.UP,
                { scaleSpeed: false }
            )
            driver.actualFloor = Math.max(0, (driver.actualFloor || 0) - 1)
        }
        await driver.sleep(P('scroll.delayBetweenSwipe'), { compensate: false })
    }
    await driver.sleep(P('scroll.delayAfterScroll'), { compensate: false })
}

const _syncActualFloor = async (driver, targetFloor) => {
    const target = Math.max(0, Math.round(Number(targetFloor) || 0))
    const currentActual = Math.max(0, Math.round(Number(driver.actualFloor ?? driver.currentFloor ?? 0)))
    driver.actualFloor = currentActual
    const diff = target - currentActual
    if (diff !== 0) {
        await _scrollFloorsPhysical(driver, diff)
    }
}

// ===== Core Game Actions =====

const openGame = async (driver, _retryDepth = 0) => {
    driver.setStep?.('Đang khởi động lại game')
    await driver.press(KeyCode.HOME)
    await driver.closeApp(ItemKeys.gameId)
    await driver.openApp(ItemKeys.gameId)
    await driver.sleep(P('game.afterLaunchDelay'), { compensate: false })
    await driver.setCurrentWindowSize?.()

    // Fast-check: some game versions resume straight into garden
    if (await haveshoponscreen(driver)) {
        await backToGame(driver)
        _resetFloorTracking(driver)
        return
    }

    // Step 1: Handle Launcher (supports both new ZingPlay Launcher and legacy 1000x1000 Launcher)
    // On 1:1 (1000x1000) and shorter screens, the new Launcher banner pushes "Game Vừa Chơi" (game1) below the fold -> swipe up to reveal it.
    let gamePosition = await driver.getCoordinateItemOnScreen(_getItemPath(ItemKeys.game1), null)
    let count = 0
    if (!gamePosition) {
        const gLaunch = _getGeometry(driver)
        const scrollLauncherOnce = async () => {
            const cx = Math.round(gLaunch.rawWidth * 0.5)
            const sy = Math.round(gLaunch.rawHeight * 0.70)
            const ey = Math.round(gLaunch.rawHeight * 0.22)
            await _actionPx(driver, [
                { duration: 0, x: cx, y: sy },
                { duration: 300, x: cx, y: ey },
            ])
            await driver.sleep(0.8, { compensate: false })
        }

        await scrollLauncherOnce()
        gamePosition = await driver.getCoordinateItemOnScreen(_getItemPath(ItemKeys.game1), null)

        while (!gamePosition && count < P('game.loginRetry')) {
            if (driver.isStopped && driver.isStopped()) return
            if (await haveshoponscreen(driver)) {
                await backToGame(driver)
                _resetFloorTracking(driver)
                return
            }
            gamePosition = await driver.getCoordinateItemOnScreen(_getItemPath(ItemKeys.game1), null)
            if (gamePosition) break

            const tk = await driver.getCoordinateItemOnScreen(_getItemPath(ItemKeys.dangnhap), null)
            if (tk) {
                await _tapCoord(driver, tk)
                await driver.sleep(1.2, { compensate: false })
                break
            }
            if (count === 2) {
                await scrollLauncherOnce()
            } else {
                await driver.sleep(1, { compensate: false })
            }
            count++
        }
    }

    count = 0
    while (!gamePosition && count <= P('game.findServerRetry')) {
        if (driver.isStopped && driver.isStopped()) return
        if (await haveshoponscreen(driver)) {
            await backToGame(driver)
            _resetFloorTracking(driver)
            return
        }
        gamePosition = await driver.getCoordinateItemOnScreen(_getItemPath(ItemKeys.game1), null)
        if (gamePosition) break
        await driver.sleep(1, { compensate: false })
        count++
    }

    if (!gamePosition) {
        if (_retryDepth < 3 && !(driver.isStopped && driver.isStopped())) {
            return await openGame(driver, _retryDepth + 1)
        }
        throw new Error('openGame: server/launcher play button (game1) not found')
    }

    await _tapCoord(driver, gamePosition)
    await driver.sleep(P('game.afterSelectServerDelay'), { compensate: false })

    // Re-sync orientation after switching from Launcher to Landscape Garden
    await driver.setCurrentWindowSize?.()
    const gardenAnchors = _getAnchors(driver)

    for (let i = 0; i < P('game.backPressCount'); i++) {
        if (driver.isStopped && driver.isStopped()) return
        await driver.press(KeyCode.BACK)
        await driver.sleep(0.6, { compensate: false })
    }
    await _tapAnchor(driver, gardenAnchors.quitStayButton)
    await driver.sleep(1, { compensate: false })

    let inGarden = false
    for (let check = 0; check < 8; check++) {
        if (driver.isStopped && driver.isStopped()) return
        if (await haveshoponscreen(driver)) {
            inGarden = true
            break
        }
        if (check === 3) {
            await backToGame(driver)
        } else {
            await driver.sleep(1, { compensate: false })
        }
    }

    if (!inGarden) {
        if (_retryDepth < 3 && !(driver.isStopped && driver.isStopped())) {
            return await openGame(driver, _retryDepth + 1)
        }
        throw new Error('openGame: game failed to load (shopGem not found)')
    }

    await backToGame(driver)
    _resetFloorTracking(driver)
    await parkFloatingOverlay(driver)
}

const openChests = async (driver, skipPrepare = false) => {
    driver.setStep?.('Đang mở rương')
    if (!skipPrepare) {
        await goDownLast(driver)
    }
    const g = _getGeometry(driver)
    const anchors = _getAnchors(driver)
    const chestHit = await driver.getCoordinateItemOnScreen(_getItemPath(ItemKeys.chest), SlotPositions.moruong)
    if (chestHit) {
        // Bong bóng rương nằm phía trên thân tàu hải tặc ~72 design px -> bấm vào thân tàu ngay dưới bong bóng
        const bubblePx = _coordToPx(driver, chestHit)
        const shipX = Math.min(g.rawWidth - 1, bubblePx.x + Math.round(20 * g.renderScale))
        const shipY = Math.min(g.rawHeight - 1, bubblePx.y + Math.round(72 * g.renderScale))
        await _tapPx(driver, shipX, shipY)
        await driver.sleep(0.2, { compensate: false })
        await _tapPx(driver, shipX, shipY)
        await driver.sleep(0.5, { compensate: false })
        await _tapAnchor(driver, anchors.chestTapSecondary)
        await driver.sleep(0.2, { compensate: false })
        await _tapAnchor(driver, anchors.chestTapSecondary)
        await driver.sleep(0.5, { compensate: false })
        for (let i = 0; i < 10; i++) {
            await _tapAnchor(driver, anchors.chestCollectTap)
            await driver.sleep(0.2, { compensate: false })
        }
        await backToGame(driver)
    } else {
        const chestAltHit = await driver.getCoordinateItemOnScreen(_getItemPath(ItemKeys.chest1), SlotPositions.moruong)
        if (chestAltHit) {
            const bubblePx = _coordToPx(driver, chestAltHit)
            const shipX = Math.min(g.rawWidth - 1, bubblePx.x + Math.round(20 * g.renderScale))
            const shipY = Math.min(g.rawHeight - 1, bubblePx.y + Math.round(72 * g.renderScale))
            await _tapPx(driver, shipX, shipY)
            await driver.sleep(0.2, { compensate: false })
            await _tapPx(driver, shipX, shipY)
            await driver.sleep(0.5, { compensate: false })
            await _tapAnchor(driver, anchors.chestAltSecondary)
            await driver.sleep(0.2, { compensate: false })
            await _tapAnchor(driver, anchors.chestAltSecondary)
            await driver.sleep(0.5, { compensate: false })
            for (let i = 0; i < 10; i++) {
                await _tapAnchor(driver, anchors.chestCollectTap)
                await driver.sleep(0.2, { compensate: false })
            }
            await backToGame(driver)
        }
    }
    await backToGame(driver)
}

const backToGame = async (driver) => {
    const anchors = _getAnchors(driver)
    for (let i = 0; i < P('game.backToGamePresses'); i++) {
        await driver.press(KeyCode.BACK)
        await driver.sleep(P('game.backToGameDelay'), { compensate: false })
    }
    await _tapAnchor(driver, anchors.quitStayButton)
    await driver.sleep(0.5, { compensate: false })
}

const goUp = async (driver, times = 1) => {
    const steps = Math.max(0, Math.round(Number(times) || 0))
    const prevLogical = Math.max(0, Math.round(Number(driver.logicalFloor ?? driver.currentFloor ?? 0)))
    const prevActual = Math.max(0, Math.round(Number(driver.actualFloor ?? prevLogical)))
    driver.actualFloor = prevActual
    driver.logicalFloor = prevLogical + steps
    driver.currentFloor = driver.logicalFloor

    const physicalDelta = driver.logicalFloor - driver.actualFloor
    if (physicalDelta !== 0) {
        await _scrollFloorsPhysical(driver, physicalDelta)
    }
}

const goDown = async (driver, times = 1) => {
    const steps = Math.max(0, Math.round(Number(times) || 0))
    const prevLogical = Math.max(0, Math.round(Number(driver.logicalFloor ?? driver.currentFloor ?? 0)))
    const prevActual = Math.max(0, Math.round(Number(driver.actualFloor ?? prevLogical)))
    driver.actualFloor = prevActual
    driver.logicalFloor = Math.max(0, prevLogical - steps)
    driver.currentFloor = driver.logicalFloor

    const physicalDelta = driver.logicalFloor - driver.actualFloor
    if (physicalDelta !== 0) {
        await _scrollFloorsPhysical(driver, physicalDelta)
    }
}

const goDownLast = async (driver) => {
    const currentFloor = Math.max(driver.actualFloor || 0, driver.logicalFloor || 0, driver.currentFloor || 0)
    await driver.swipe({ x: 50, y: 50 }, { x: 50, y: 50 - P('scroll.downDistance') }, SwipeDirection.UP, { scaleSpeed: false })
    await driver.sleep(P('scroll.delayBetweenSwipe'), { compensate: false })
    for (let i = 0; i < 2; i++) {
        await driver.swipe({ x: 50, y: 50 }, { x: 50, y: 50 + P('scroll.upDistance') }, SwipeDirection.DOWN, { scaleSpeed: false })
        await driver.sleep(P('scroll.delayBetweenSwipe'), { compensate: false })
    }
    await driver.sleep(P('scroll.delayAfterScroll'), { compensate: false })

    const anchors = _getAnchors(driver)
    let xuongDayHit = null
    try {
        if (typeof driver.getCoordinateItemOnScreen === 'function') {
            xuongDayHit = await driver.getCoordinateItemOnScreen(_getItemPath(ItemKeys.goDownLast), SlotPositions.xuongday)
        }
    } catch (_) {
        xuongDayHit = null
    }
    if (xuongDayHit) {
        await _tapCoord(driver, xuongDayHit)
    } else {
        await _tapAnchor(driver, anchors.groundReturnButton)
    }

    const sleepTime = Math.min(
        P('scroll.goDownLastMaxSleep'),
        Math.max(P('scroll.goDownLastMinSleep'), P('scroll.goDownLastMinSleep') + currentFloor * P('scroll.goDownLastPerFloor'))
    )
    await driver.sleep(sleepTime, { compensate: false })
    _resetFloorTracking(driver)
}

const _buildVisiblePotPointsPx = (driver, floorCount, lastFloorPot) => {
    const floorEngine = _getFloorEngine(driver)
    const duration = P('plant.swipeDuration')
    const pts = []
    for (let rowIdx = 0; rowIdx < floorCount; rowIdx++) {
        const row = floorEngine.resolveRow(rowIdx)
        const isLastRow = rowIdx === floorCount - 1
        const maxPot = isLastRow ? Math.min(row.potCenters.length - 1, Math.max(0, Number(lastFloorPot))) : row.potCenters.length - 1
        for (let i = 0; i <= maxPot; i++) {
            pts.push({
                duration,
                x: row.potCenters[i].x,
                y: row.potCenters[i].y,
            })
        }
    }
    return pts
}

const _harvestVisibleChunk = async (driver, mutex, chunkFloors, lastFloorPot, skipBackToGame = false) => {
    if (mutex.value >= 1) return
    const floorEngine = _getFloorEngine(driver)
    const row0 = floorEngine.resolveRow(0)
    const openerPot = row0.openerPot || row0.potCenters[0]
    const duration = P('plant.harvestSwipeDuration')

    await _tapPx(driver, openerPot.x, openerPot.y)
    await driver.sleep(P('plant.openMenuDelay'), { compensate: false })

    let count = 0
    let basketCoord = await driver.getCoordinateItemOnScreen(_getItemPath(ItemKeys.harvestBasket), SlotPositions.thuhoach)
    while (!basketCoord) {
        if (count > P('plant.harvestMaxRetry')) {
            await backToGame(driver)
            if (!(await haveshoponscreen(driver))) {
                await (module.exports.openGame || openGame)(driver)
                mutex.value = 1
                return
            }
            break
        }
        await _tapPx(driver, openerPot.x, openerPot.y)
        await driver.sleep(P('plant.openMenuDelay'), { compensate: false })
        basketCoord = await driver.getCoordinateItemOnScreen(_getItemPath(ItemKeys.harvestBasket), SlotPositions.thuhoach)
        count++
    }

    if (basketCoord && count <= P('plant.harvestMaxRetry')) {
        const startPx = _coordToPx(driver, basketCoord)
        const potPoints = _buildVisiblePotPointsPx(driver, chunkFloors, lastFloorPot).map((p) => ({
            duration,
            x: p.x,
            y: p.y,
        }))
        const pointList = [{ duration: 0, x: startPx.x, y: startPx.y }, ...potPoints]
        await _actionPx(driver, pointList)
        if (!skipBackToGame) await backToGame(driver)
    }
}

const harvestTrees = async (driver, mutex, floor = 4, pot = 5, sukien = false) => {
    if (mutex.value >= 1) return
    driver.setStep?.('Đang thu hoạch cây')

    const startLogical = Math.max(0, Math.round(Number(driver.logicalFloor ?? driver.currentFloor ?? 0)))
    driver.logicalFloor = startLogical
    await _syncActualFloor(driver, startLogical)

    const totalFloors = Math.max(1, Math.round(Number(floor) || 4))
    const maxVisible = _getVisibleFloors(driver)
    let doneFloors = 0

    while (doneFloors < totalFloors) {
        if (mutex.value >= 1 || (driver.isStopped && driver.isStopped())) return
        const chunkFloors = Math.min(maxVisible, totalFloors - doneFloors)
        const isLastChunk = doneFloors + chunkFloors >= totalFloors
        const chunkPot = isLastChunk ? pot : 5

        await _harvestVisibleChunk(driver, mutex, chunkFloors, chunkPot, sukien || !isLastChunk)
        doneFloors += chunkFloors

        if (doneFloors < totalFloors && mutex.value < 1 && !(driver.isStopped && driver.isStopped())) {
            await _scrollFloorsPhysical(driver, chunkFloors)
        }
    }
}

const catchBugAtPot = async (driver, potIndex, absoluteFloorIndex, startFloorIndex, checkedPots) => {
    const potId = `${absoluteFloorIndex}_${potIndex}`
    if (checkedPots.has(potId)) {
        console.log(`Chậu thứ ${potIndex + 1} ở Tầng ${absoluteFloorIndex + 1} đã được kiểm tra hoặc là chậu liền kề chậu đã bắt bọ, bỏ qua.`)
        return false
    }

    const floorOffsetOnScreen = Math.max(0, Math.min(3, absoluteFloorIndex - startFloorIndex))
    const floorEngine = _getFloorEngine(driver)
    const row = floorEngine.resolveRow(floorOffsetOnScreen)
    const targetPot = row.potCenters[potIndex] || row.potCenters[0]
    const g = _getGeometry(driver)
    const anchors = _getAnchors(driver)

    console.log(`Đang thử bắt bọ trực tiếp tại Chậu thứ ${potIndex + 1} ở Tầng ${absoluteFloorIndex + 1} (Tọa độ: ${targetPot.x}, ${targetPot.y} px)`)

    await _tapPx(driver, targetPot.x, targetPot.y)
    await driver.sleep(P('bug.tapPotDelay'), { compensate: false })

    let votxanh = null
    for (let i = 0; i <= 2; i++) {
        votxanh = await driver.getCoordinateItemOnScreen(_getItemPath(ItemKeys.xanhbatbo), SlotPositions.batbo, P('bug.netMatchRate'))
        if (votxanh) break
        await driver.sleep(P('image.retryDelay'), { compensate: false })
    }

    if (votxanh) {
        console.log(`Đã phát hiện thấy Vợt Xanh! Tiến hành kéo vợt bắt bọ.`)
        const netPx = _coordToPx(driver, votxanh)
        const offsetX = Math.round(16 * g.renderScale)
        const offsetY = Math.round(10 * g.renderScale)
        const pointList = [
            { duration: 0, x: netPx.x, y: netPx.y },
            {
                duration: P('bug.netSwipeDuration'),
                x: targetPot.x + offsetX,
                y: Math.max(0, targetPot.y - offsetY),
            },
        ]
        await _actionPx(driver, pointList)
        await driver.sleep(P('bug.afterNetDelay'), { compensate: false })
        await _tapAnchor(driver, anchors.trayDismissSafeTap)
        await driver.sleep(P('bug.closePanelDelay'), { compensate: false })
        checkedPots.add(`${absoluteFloorIndex}_${potIndex}`)
        return true
    } else {
        console.log(`Chậu thứ ${potIndex + 1} không có vợt xanh, đóng bảng chọn.`)
        checkedPots.add(potId)
        await driver.sleep(P('bug.closePanelDelay'), { compensate: false })
        await _tapAnchor(driver, anchors.trayDismissSafeTap)
        await driver.sleep(P('bug.closePanelDelay'), { compensate: false })
        return false
    }
}

const findbugonfloor = async (driver, BugKeys) => {
    driver.setStep?.('Đang bắt bọ')
    const normalizeKey = (k) => {
        if (k === 'ong' || k === 'ong-vang') return 'ong-vang'
        if (k === 'buom' || k === 'buom-hong') return 'buom-hong'
        if (k === 'chuonchuon' || k === 'chuon-chuon') return 'chuon-chuon'
        return k
    }

    const limits = {}
    if (!driver.caughtCounts) {
        driver.caughtCounts = {
            'ong-vang': 0,
            'buom-hong': 0,
            'chuon-chuon': 0,
        }
    }
    const caughtCounts = driver.caughtCounts
    let bugTypesToDetect = []

    if (Array.isArray(BugKeys)) {
        for (const item of BugKeys) {
            if (item && typeof item === 'object' && 'key' in item) {
                const norm = normalizeKey(item.key)
                limits[norm] = parseInt(item.value) || 9999
                bugTypesToDetect.push(norm)
            } else if (typeof item === 'string') {
                const norm = normalizeKey(item)
                limits[norm] = 9999
                bugTypesToDetect.push(norm)
            }
        }
    } else if (typeof BugKeys === 'string') {
        const norm = normalizeKey(BugKeys)
        limits[norm] = 9999
        bugTypesToDetect.push(norm)
    }

    if (bugTypesToDetect.length === 0) {
        bugTypesToDetect = ['ong-vang', 'buom-hong', 'chuon-chuon']
    }

    await goFriendHouse(driver, 0)
    await driver.sleep(1, { compensate: false })

    // Lên 1 tầng để tầng 1 làm đáy màn hình
    await goUp(driver, 1)
    await driver.sleep(1, { compensate: false })

    const batchSize = _getVisibleFloors(driver) // 2 cho 16:9 & 4:3, 4 cho màn cao như 1:1 (1000x1000 -> 1280x1280)
    const bugStepParam = Number(P('bug.floorStepDesignPx')) || 282
    let currentFloor = 1
    let totalCaught = 0
    let totalDetectedThisRun = 0

    while (currentFloor <= 10) {
        if (driver.isStopped && driver.isStopped()) break

        const allLimitsReached = bugTypesToDetect.every((type) => caughtCounts[type] >= (limits[type] || 9999))
        if (allLimitsReached) {
            console.log('Đã đạt giới hạn số lượng bắt cho tất cả các loại bọ được chỉ định. Dừng quét.')
            break
        }

        const baseFloor = currentFloor
        const checkedPots = new Set()
        const activeBugsForRound = bugTypesToDetect.filter((type) => caughtCounts[type] < (limits[type] || 9999))
        if (activeBugsForRound.length === 0) break

        const startFloorIndex = baseFloor - 1
        const floorEngine = _getFloorEngine(driver)
        const allROIs = []
        for (let floorOffset = 0; floorOffset < batchSize; floorOffset++) {
            const actualFloorIndex = startFloorIndex + floorOffset
            if (actualFloorIndex >= 10) break
            const rowROIs = floorEngine.resolveBugROIsForRow(floorOffset, actualFloorIndex, bugStepParam)
            allROIs.push(...rowROIs)
        }

        if (allROIs.length === 0) break

        const endFloorDisplay = Math.min(10, startFloorIndex + batchSize)
        console.log(`Đang chụp ảnh phân tích Tầng ${startFloorIndex + 1} đến ${endFloorDisplay}...`)
        driver.setStep?.(`Đang bắt bọ tầng ${startFloorIndex + 1}-${endFloorDisplay}`)

        const screenshots = []
        const shotCount = P('bug.screenshotCount')
        for (let s = 0; s < shotCount; s++) {
            screenshots.push(await driver.screenshot())
            if (s < shotCount - 1) await driver.sleep(P('bug.screenshotInterval'), { compensate: false })
        }

        const detectedBugs = await detectBugInROIs(screenshots, allROIs, activeBugsForRound, startFloorIndex)
        totalDetectedThisRun += detectedBugs.length

        const bugsOnFloor1And2 = []
        const bugsOnUpperFloors = []
        for (const bug of detectedBugs) {
            const floorNum = bug.roi.floorIndex + 1
            if (floorNum <= baseFloor + 1) {
                bugsOnFloor1And2.push(bug)
            } else {
                bugsOnUpperFloors.push(bug)
            }
        }

        // 1. Bắt bọ trên 2 tầng đáy an toàn (Row 0 & Row 1)
        if (bugsOnFloor1And2.length > 0) {
            for (const bug of bugsOnFloor1And2) {
                const normBugKey = normalizeKey(bug.bugKey)
                if (caughtCounts[normBugKey] >= (limits[normBugKey] || 9999)) continue
                const potId = `${bug.roi.floorIndex}_${bug.index - 1}`
                if (checkedPots.has(potId)) continue

                const success = await catchBugAtPot(driver, bug.index - 1, bug.roi.floorIndex, startFloorIndex, checkedPots)
                if (success) {
                    totalCaught++
                    caughtCounts[normBugKey]++
                    stats.recordBugCaught(normBugKey, 1)
                }
            }
        }

        // 2. Xử lý tầng trên nếu batchSize >= 3 (VD 4 tầng cũ hoặc người dùng bật 3 tầng)
        const nextFloor = baseFloor + batchSize
        if (batchSize >= 3 && bugsOnUpperFloors.length > 0) {
            await goUp(driver, 2)
            await driver.sleep(1, { compensate: false })
            const newStartFloorIndex = baseFloor + 1
            for (const bug of bugsOnUpperFloors) {
                const normBugKey = normalizeKey(bug.bugKey)
                if (caughtCounts[normBugKey] >= (limits[normBugKey] || 9999)) continue
                const potId = `${bug.roi.floorIndex}_${bug.index - 1}`
                if (checkedPots.has(potId)) continue

                const success = await catchBugAtPot(driver, bug.index - 1, bug.roi.floorIndex, newStartFloorIndex, checkedPots)
                if (success) {
                    totalCaught++
                    caughtCounts[normBugKey]++
                    stats.recordBugCaught(normBugKey, 1)
                }
            }
            const remainingStep = batchSize - 2
            if (nextFloor <= 10 && remainingStep > 0) {
                await goUp(driver, remainingStep)
                await driver.sleep(1, { compensate: false })
            }
        } else if (nextFloor <= 10) {
            await goUp(driver, batchSize)
            await driver.sleep(1, { compensate: false })
        }

        currentFloor = nextFloor
    }

    if (totalCaught > 0) {
        console.log(`Đã bắt được ${totalCaught} con bọ, qua nhà bạn bè để reset bọ...`)
        await goFriendHouse(driver, 1)
        await driver.sleep(1, { compensate: false })
        await goUp(driver, 2)
        await driver.sleep(0.5, { compensate: false })
    } else {
        console.log(`Không bắt được con bọ nào trong lượt chạy này.`)
    }

    const remainingActiveBugs = bugTypesToDetect.filter((type) => caughtCounts[type] < (limits[type] || 9999))
    if (remainingActiveBugs.length > 0) {
        if (driver.consecutiveEmptyBugRuns === undefined) {
            driver.consecutiveEmptyBugRuns = 0
        }
        if (totalDetectedThisRun === 0) {
            driver.consecutiveEmptyBugRuns++
            console.log(`[Bắt bọ Debug] Không tìm thấy bọ trong chu kỳ này. Số lần không thấy liên tiếp: ${driver.consecutiveEmptyBugRuns}/10`)
            if (driver.consecutiveEmptyBugRuns >= 10) {
                console.log(`[Bắt bọ] Không tìm thấy bọ trong 10 lần quét liên tiếp. Tiến hành mở lại game...`)
                driver.consecutiveEmptyBugRuns = 0
                await (module.exports.openGame || openGame)(driver)
            }
        } else {
            driver.consecutiveEmptyBugRuns = 0
        }
    } else {
        driver.consecutiveEmptyBugRuns = 0
    }

    await goMyHouse(driver)
}

const findTreeOnScreen = async (driver, treeKey, isFindNext = true) => {
    const anchors = _getAnchors(driver)
    let slotItem = await driver.getCoordinateItemOnScreen(_getItemPath(treeKey), SlotPositions.caytrong)
    let retryCount = 0
    while (!slotItem && retryCount++ < 5) {
        await _tapAnchor(driver, isFindNext ? anchors.seedNextArrow : anchors.seedPrevArrow)
        await driver.sleep(0.2, { compensate: false })
        slotItem = await driver.getCoordinateItemOnScreen(_getItemPath(treeKey), SlotPositions.caytrong)
    }
    return slotItem
}

const _plantVisibleChunk = async (driver, mutex, treeKey, chunkFloors, lastFloorPot, isFindNext = true, skipBackToGame = false) => {
    if (mutex.value >= 1) return
    const floorEngine = _getFloorEngine(driver)
    const row0 = floorEngine.resolveRow(0)
    const openerPot = row0.openerPot || row0.potCenters[0]

    await _tapPx(driver, openerPot.x, openerPot.y)
    await driver.sleep(P('plant.openMenuDelay'), { compensate: false })

    let slotTree = await findTreeOnScreen(driver, treeKey, isFindNext)
    if (!slotTree) {
        if (!(await haveshoponscreen(driver))) {
            await (module.exports.openGame || openGame)(driver)
            mutex.value = 1
            return
        }
        await _harvestVisibleChunk(driver, mutex, chunkFloors, lastFloorPot, true)
        if (mutex.value >= 1) return
        await driver.sleep(0.5, { compensate: false })
        await _tapPx(driver, openerPot.x, openerPot.y)
        await driver.sleep(P('plant.openMenuDelay'), { compensate: false })
        slotTree = await findTreeOnScreen(driver, treeKey, isFindNext)
        if (!slotTree) {
            await backToGame(driver)
            return
        }
    }

    const seedPx = _coordToPx(driver, slotTree)
    const potPoints = _buildVisiblePotPointsPx(driver, chunkFloors, lastFloorPot)
    const pointList = [{ duration: 0, x: seedPx.x, y: seedPx.y }, ...potPoints]

    await driver.sleep(P('plant.beforeSwipeDelay'), { compensate: false })
    await _actionPx(driver, pointList)
    if (!skipBackToGame) {
        await backToGame(driver)
    }
}

const plantTrees = async (driver, mutex, treeKey, floor = 4, pot = 5, isFindNext = true, sukien = false) => {
    if (mutex.value >= 1) return
    driver.setStep?.(`Đang trồng cây (${treeKey})`)

    const startLogical = Math.max(0, Math.round(Number(driver.logicalFloor ?? driver.currentFloor ?? 0)))
    driver.logicalFloor = startLogical
    await _syncActualFloor(driver, startLogical)

    const totalFloors = Math.max(1, Math.round(Number(floor) || 4))
    const maxVisible = _getVisibleFloors(driver)
    let doneFloors = 0

    while (doneFloors < totalFloors) {
        if (mutex.value >= 1 || (driver.isStopped && driver.isStopped())) return
        const chunkFloors = Math.min(maxVisible, totalFloors - doneFloors)
        const isLastChunk = doneFloors + chunkFloors >= totalFloors
        const chunkPot = isLastChunk ? pot : 5

        await _plantVisibleChunk(driver, mutex, treeKey, chunkFloors, chunkPot, isFindNext, sukien || !isLastChunk)
        doneFloors += chunkFloors

        if (doneFloors < totalFloors && mutex.value < 1 && !(driver.isStopped && driver.isStopped())) {
            await _scrollFloorsPhysical(driver, chunkFloors)
        }
    }
}

const MAKE_PROD_ALIASES = {
    'nuoc-hoa-hoa-hong': 'nuoc-hoa-hong',
}

const _getMakeRecipeIconPath = (itemKey) => {
    if (!itemKey) return null
    const key = String(itemKey).trim()
    const prodName = MAKE_PROD_ALIASES[key] || key
    const candidates = [
        { path: resolve(__dirname, `./icons_prod/${prodName}.png`), source: 'icons_prod', threshold: 0.90, fastAccept: 0.93 },
        { path: resolve(__dirname, `./icons/${key}.png`), source: 'icons', threshold: 0.78, fastAccept: 0.88 },
        { path: resolve(__dirname, `./item/${key}.png`), source: 'item', threshold: 0.78, fastAccept: 0.88 },
    ]
    return candidates.find((c) => fs.existsSync(c.path)) || null
}

const _jimpToBgrMat = (jimpImg) => {
    const rgba = cv.matFromImageData(jimpImg.bitmap)
    const bgr = new cv.Mat()
    try {
        cv.cvtColor(rgba, bgr, cv.COLOR_RGBA2BGR)
        return bgr
    } finally {
        rgba.delete()
    }
}

const _getRecipeBoxSignature = (img, g, anchors) => {
    const rs = g.renderScale || 1
    const half = Math.max(8, Math.round(14 * rs))
    const step = Math.max(2, Math.round(4 * rs))
    const w = img.bitmap.width
    const h = img.bitmap.height
    const data = img.bitmap.data
    const sig = []
    for (let s = 0; s < anchors.makeSlotList.length; s++) {
        const pt = g.resolvePointToScreen(anchors.makeSlotList[s])
        const x0 = Math.max(0, pt.x - half)
        const y0 = Math.max(0, pt.y - half)
        const x1 = Math.min(w - 1, pt.x + half)
        const y1 = Math.min(h - 1, pt.y + half)
        for (let y = y0; y <= y1; y += step) {
            for (let x = x0; x <= x1; x += step) {
                const i = (y * w + x) * 4
                sig.push(data[i], data[i + 1], data[i + 2])
            }
        }
    }
    return sig
}

const _signatureDiff = (a, b) => {
    if (!a || !b || a.length !== b.length || a.length === 0) return Infinity
    let sum = 0
    for (let i = 0; i < a.length; i++) {
        sum += Math.abs(a[i] - b[i])
    }
    return sum / a.length
}

const _matchMakeRecipeOnFrame = (img, tplBgr, g, anchors) => {
    const rs = g.renderScale || 1
    // Generous margin around each recipe icon so slight Y shifts on 1:1 / 4:3 / 16:9 never clip the bag bottom
    const boxSize = Math.max(tplBgr.cols + 20, tplBgr.rows + 20, Math.round(104 * rs))
    const half = Math.round(boxSize / 2)
    const w = img.bitmap.width
    const h = img.bitmap.height
    let best = { slotIndex: -1, px: 0, py: 0, score: -1 }
    for (let s = 0; s < anchors.makeSlotList.length; s++) {
        const pt = g.resolvePointToScreen(anchors.makeSlotList[s])
        const x0 = Math.max(0, Math.min(w - 1, pt.x - half))
        const y0 = Math.max(0, Math.min(h - 1, pt.y - half))
        const cw = Math.max(1, Math.min(w - x0, boxSize))
        const ch = Math.max(1, Math.min(h - y0, boxSize))
        if (cw < tplBgr.cols || ch < tplBgr.rows) continue
        const crop = img.clone().crop(x0, y0, cw, ch)
        let cropMat = null
        let res = null
        try {
            cropMat = _jimpToBgrMat(crop)
            res = new cv.Mat()
            cv.matchTemplate(cropMat, tplBgr, res, cv.TM_CCOEFF_NORMED)
            const mm = cv.minMaxLoc(res)
            if (Number.isFinite(mm.maxVal) && mm.maxVal > best.score) {
                best = {
                    slotIndex: s,
                    px: x0 + mm.maxLoc.x + Math.floor(tplBgr.cols / 2),
                    py: y0 + mm.maxLoc.y + Math.floor(tplBgr.rows / 2),
                    score: mm.maxVal,
                }
            }
        } finally {
            cropMat && cropMat.delete()
            res && res.delete()
        }
    }
    return best
}

const _navigateMakePages = async (driver, anchors, delta) => {
    const steps = Math.abs(Math.round(delta || 0))
    const arrow = delta >= 0 ? anchors.makeNextArrow : anchors.makePrevArrow
    for (let i = 0; i < steps; i++) {
        await _tapAnchor(driver, arrow)
        await driver.sleep(0.3, { compensate: false })
    }
}

/**
 * Find a machine recipe slot by item image across pages (next then prev),
 * caching its page delta and coordinates on driver.makeRecipeCache until the auto stops.
 */
const _findMakeRecipeSlot = async (driver, targetKey, absFloor = 0) => {
    if (!driver.makeRecipeCache) {
        driver.makeRecipeCache = new Map()
    }
    const g = _getGeometry(driver)
    const anchors = _getAnchors(driver)
    const cacheKey = `${absFloor}:${targetKey}`

    if (driver.makeRecipeCache.has(cacheKey)) {
        const cached = driver.makeRecipeCache.get(cacheKey)
        if (cached.pageDelta !== 0) {
            await _navigateMakePages(driver, anchors, cached.pageDelta)
        }
        const pt = cached.imgW === g.rawWidth && cached.imgH === g.rawHeight
            ? { x: cached.px, y: cached.py }
            : g.resolvePointToScreen(anchors.makeSlotList[cached.slotIndex] || anchors.makeSlotList[0])
        return { x: pt.x, y: pt.y, slotIndex: cached.slotIndex, pageDelta: cached.pageDelta, fromCache: true }
    }

    const tplInfo = _getMakeRecipeIconPath(targetKey)
    if (!tplInfo) {
        driver.appendLog?.(`[Sản xuất] Không có ảnh mẫu cho công thức "${targetKey}".`)
        return null
    }
    if (typeof driver.screenshot !== 'function') {
        return null
    }

    const captureFrame = async () => {
        try {
            const buf = await _captureScreenshotBuffer(driver)
            return buf ? await Jimp.read(buf) : null
        } catch (_) {
            return null
        }
    }

    const firstImg = await captureFrame()
    if (!firstImg) return null
    driver.syncWindowSize?.(firstImg.bitmap.width, firstImg.bitmap.height)
    const frameG0 = createGeometry(firstImg.bitmap.width, firstImg.bitmap.height)

    // Always scale the template using the live screenshot's own geometry (never stale driver width/height)
    const rawTpl = await Jimp.read(tplInfo.path)
    const tw = Math.max(8, Math.round(rawTpl.bitmap.width * (frameG0.renderScale || 1)))
    const th = Math.max(8, Math.round(rawTpl.bitmap.height * (frameG0.renderScale || 1)))
    if (tw !== rawTpl.bitmap.width || th !== rawTpl.bitmap.height) {
        rawTpl.resize(tw, th)
    }

    let tplBgr = null
    try {
        tplBgr = _jimpToBgrMat(rawTpl)
        let currentPageDelta = 0
        let bestOverall = { slotIndex: -1, px: 0, py: 0, score: -1, pageDelta: 0, imgW: firstImg.bitmap.width, imgH: firstImg.bitmap.height }

        const checkCurrentPage = async (img) => {
            if (!img) return null
            const frameG = createGeometry(img.bitmap.width, img.bitmap.height)
            const hit = _matchMakeRecipeOnFrame(img, tplBgr, frameG, anchors)
            if (hit.score > bestOverall.score) {
                bestOverall = {
                    ...hit,
                    pageDelta: currentPageDelta,
                    imgW: img.bitmap.width,
                    imgH: img.bitmap.height,
                }
            }
            return hit
        }

        let lastSig = _getRecipeBoxSignature(firstImg, frameG0, anchors)
        let hit = await checkCurrentPage(firstImg)

        if (!hit || hit.score < tplInfo.fastAccept) {
            // Sweep forward using makeNextArrow (stops early when recipe grid pixels stop changing)
            const maxSteps = 5
            for (let step = 0; step < maxSteps; step++) {
                await _tapAnchor(driver, anchors.makeNextArrow)
                await driver.sleep(0.3, { compensate: false })
                const img = await captureFrame()
                if (!img) break
                const sig = _getRecipeBoxSignature(img, createGeometry(img.bitmap.width, img.bitmap.height), anchors)
                if (_signatureDiff(lastSig, sig) < 2.5) break
                lastSig = sig
                currentPageDelta++
                hit = await checkCurrentPage(img)
                if (hit && hit.score >= tplInfo.fastAccept) break
            }
        }

        if (bestOverall.score < tplInfo.fastAccept) {
            // Sweep backward using makePrevArrow to catch recipes before the opening page
            const maxBack = currentPageDelta + 6
            for (let step = 0; step < maxBack; step++) {
                await _tapAnchor(driver, anchors.makePrevArrow)
                await driver.sleep(0.3, { compensate: false })
                const img = await captureFrame()
                if (!img) break
                const sig = _getRecipeBoxSignature(img, createGeometry(img.bitmap.width, img.bitmap.height), anchors)
                if (_signatureDiff(lastSig, sig) < 2.5) break
                lastSig = sig
                currentPageDelta--
                hit = await checkCurrentPage(img)
                if (hit && hit.score >= tplInfo.fastAccept) break
            }
        }

        if (bestOverall.slotIndex < 0 || bestOverall.score < tplInfo.threshold) {
            driver.appendLog?.(`[Sản xuất] Không tìm thấy "${targetKey}" (điểm cao nhất ${bestOverall.score.toFixed(3)} < ${tplInfo.threshold}).`)
            return null
        }

        const moveDelta = bestOverall.pageDelta - currentPageDelta
        if (moveDelta !== 0) {
            await _navigateMakePages(driver, anchors, moveDelta)
        }
        driver.makeRecipeCache.set(cacheKey, {
            pageDelta: bestOverall.pageDelta,
            slotIndex: bestOverall.slotIndex,
            px: bestOverall.px,
            py: bestOverall.py,
            imgW: bestOverall.imgW,
            imgH: bestOverall.imgH,
            score: bestOverall.score,
        })
        driver.appendLog?.(`[Sản xuất] Đã lưu vị trí "${targetKey}" (${tplInfo.source}, pageDelta=${bestOverall.pageDelta}, ô #${bestOverall.slotIndex}, score=${bestOverall.score.toFixed(3)}).`)
        return {
            x: bestOverall.px,
            y: bestOverall.py,
            slotIndex: bestOverall.slotIndex,
            pageDelta: bestOverall.pageDelta,
            score: bestOverall.score,
            fromCache: false,
        }
    } finally {
        tplBgr && tplBgr.delete()
    }
}

const makeItems = async (driver, floor = 1, slot = 0, number = 1, mutex, itemKey = null) => {
    if (mutex.value >= 1) return
    driver.setStep?.(`Đang sản xuất (tầng ${floor})`)
    if ((!driver.width || !driver.height) && typeof driver.setCurrentWindowSize === 'function') {
        await driver.setCurrentWindowSize().catch(() => {})
    }

    const startLogical = Math.max(0, Math.round(Number(driver.logicalFloor ?? driver.currentFloor ?? 0)))
    driver.logicalFloor = startLogical
    const maxVisible = _getVisibleFloors(driver)
    const requestedFloorOffset = Math.max(0, Math.round(Number(floor) || 1) - 1)
    let visibleRowIdx = requestedFloorOffset
    if (requestedFloorOffset >= maxVisible) {
        const extraShift = requestedFloorOffset - (maxVisible - 1)
        await _syncActualFloor(driver, startLogical + extraShift)
        visibleRowIdx = maxVisible - 1
    } else {
        await _syncActualFloor(driver, startLogical)
    }

    const floorEngine = _getFloorEngine(driver)
    const machineRow = floorEngine.resolveRow(visibleRowIdx)
    const machinePt = machineRow.machineCenter
    const machineInfoPt = machineRow.machineInfoCenter

    for (let i = 0; i < P('make.preTapCount'); i++) {
        await _tapPx(driver, machinePt.x, machinePt.y)
        await driver.sleep(P('make.preTapDelay'), { compensate: false })
    }

    let count = 0
    let emptySlotCoord = await driver.getCoordinateItemOnScreen(_getItemPath(ItemKeys.emptyProductionSlot), SlotPositions.sanxuat)
    while (!emptySlotCoord) {
        await _tapPx(driver, machinePt.x, machinePt.y)
        await driver.sleep(P('make.collectDelay'), { compensate: false })
        emptySlotCoord = await driver.getCoordinateItemOnScreen(_getItemPath(ItemKeys.emptyProductionSlot), SlotPositions.sanxuat)
        if (emptySlotCoord) break
        count++
        if (count > P('make.maxRetry')) {
            await backToGame(driver)
            await _tapPx(driver, machinePt.x, machinePt.y)
            await driver.sleep(1, { compensate: false })
            if (await driver.haveItemOnScreen(_getItemPath(ItemKeys.fullkho), SlotPositions.fullkho)) {
                mutex.value = 1
                await backToGame(driver)
                break
            }
            await backToGame(driver)
            await driver.sleep(0.5, { compensate: false })
            await _tapPx(driver, machinePt.x, machinePt.y)
            await driver.sleep(P('make.collectDelay'), { compensate: false })
            emptySlotCoord = await driver.getCoordinateItemOnScreen(_getItemPath(ItemKeys.emptyProductionSlot), SlotPositions.sanxuat)
            if (emptySlotCoord) {
                break
            }
            if (!(await haveshoponscreen(driver))) {
                await (module.exports.openGame || openGame)(driver)
                mutex.value = 1
                return
            }
            await goDownLast(driver)
            await goUp(driver, 1)
            break
        }
    }
    if (mutex.value >= 1 || !emptySlotCoord) {
        return
    }

    const g = _getGeometry(driver)
    const anchors = _getAnchors(driver)
    const targetItemKey = (typeof itemKey === 'string' && itemKey.trim())
        ? itemKey.trim()
        : (typeof slot === 'string' && slot.trim() && !/^\d+$/.test(slot.trim()) ? slot.trim() : null)

    let recipePt = null
    if (targetItemKey) {
        const absFloor = startLogical + requestedFloorOffset
        recipePt = await _findMakeRecipeSlot(driver, targetItemKey, absFloor)
        if (!recipePt) {
            await backToGame(driver)
            return
        }
    } else {
        const safeSlot = Math.max(0, Math.round(Number(slot) || 0))
        const pageIndex = Math.floor(safeSlot / anchors.makeSlotList.length)
        const localSlotIndex = safeSlot % anchors.makeSlotList.length

        for (let p = 0; p < pageIndex; p++) {
            await _tapAnchor(driver, anchors.makeNextArrow)
            await driver.sleep(0.3, { compensate: false })
        }

        recipePt = g.resolvePointToScreen(anchors.makeSlotList[localSlotIndex])
    }
    const dropPt = g.resolvePointToScreen(anchors.defaultProductDrop)

    for (let i = 0; i < number; i++) {
        await _actionPx(driver, [
            { duration: 0, x: recipePt.x, y: recipePt.y },
            { duration: P('make.dragDuration'), x: dropPt.x, y: dropPt.y },
        ])
        await driver.sleep(P('make.delayPerItem'), { compensate: false })
    }
    await driver.sleep(P('make.afterMakeDelay'), { compensate: false })

    // Mở thông tin máy & bấm nút sửa độ bền máy (đa độ phân giải & 1000x1000), sau đó đóng panel quay lại game
    await _tapPx(driver, machineInfoPt.x, machineInfoPt.y)
    await driver.sleep(P('make.closePanelDelay'), { compensate: false })
    await _tapAnchor(driver, anchors.makeRepairConfirmButton)
    await driver.sleep(P('make.closePanelDelay'), { compensate: false })
    await backToGame(driver)
}

const _getItemOption = (items, itemId, defaultOption) => {
    if (Array.isArray(items)) {
        const item = items.find((el) => el.key === itemId)
        return item && item.option ? item.option : defaultOption
    }
    return defaultOption
}

const _formatTappedCoord = (driver) => {
    const pt = driver && driver.lastTappedPoint
    if (!pt || !Number.isFinite(pt.x) || !Number.isFinite(pt.y)) return ''
    return ` (${pt.x.toFixed(1)}%, ${pt.y.toFixed(1)}%)`
}

const _sellSelectedItem = async (driver, option, items, itemId, isAds, mutex2, maxPrice = false, priceState = null, slotInfo = null) => {
    const anchors = _getAnchors(driver)
    while (itemId) {
        const currentOption = _getItemOption(items, itemId, option)
        let tapped = await driver.tapItemOnScreen(_getItemPath(itemId), SlotPositions.bando)
        if (!tapped) {
            // Confirm picker is actually open before blaming the item (guards against stale/sold slot taps)
            const pickerOpen = typeof driver.haveItemOnScreen === 'function'
                ? await driver.haveItemOnScreen(_getItemPath(ItemKeys.chuachon), SlotPositions.p2)
                : true
            if (!pickerOpen) {
                const slotDesc = slotInfo ? `${slotInfo.type}@(${slotInfo.coord?.px},${slotInfo.coord?.py})` : 'unknown'
                driver.appendLog?.(`[Bán hàng] Bảng kho chưa mở sau khi bấm ô ${slotDesc} → xóa cache quầy và quét lại (giữ nguyên "${itemId}").`)
                return { nextItemId: itemId, pickerClosed: true }
            }
            // Picker is open: retry once after re-tapping the category tab
            await _tapAnchor(driver, anchors.sellOptions[currentOption] || anchors.sellOptions[0])
            await driver.sleep(P('sell.selectSlotDelay'), { compensate: false })
            tapped = await driver.tapItemOnScreen(_getItemPath(itemId), SlotPositions.bando)
        }
        if (tapped) {
            driver.appendLog?.(`[Bán hàng] Bán ${itemId}${_formatTappedCoord(driver)}`)
            const wantMaxPrice = Boolean(maxPrice || driver?.maxSellPrice)
            const priceSet = priceState && priceState.priceMaxedItems
            const applyMaxPrice = wantMaxPrice && !(priceSet && priceSet.has(itemId))
            await _sell(driver, isAds, { maxPrice: applyMaxPrice, explicitMaxPrice: true })
            if (applyMaxPrice && priceSet) {
                priceSet.add(itemId)
            }
            if (currentOption == SellItemOptions.other) {
                await driver.sleep(0.3, { compensate: false })
                await _tapAnchor(driver, anchors.sellOtherConfirmButton)
            }
            mutex2.value++
            return { nextItemId: _getItemId(items), pickerClosed: false }
        } else {
            driver.appendLog?.(`[Bán hàng] Không thấy "${itemId}" ở tab ${currentOption} → bỏ qua món này.`)
            if (Array.isArray(items)) {
                const idx = items.findIndex((el) => el.key === itemId)
                if (idx >= 0) items[idx].value = 0
            }
            itemId = _getItemId(items)
        }
    }
    return { nextItemId: null, pickerClosed: false }
}

const _dedupAndSortStallCoords = (points, g) => {
    const minDist = Math.max(20, Math.round(40 * (g.renderScale || 1)))
    const rowTol = Math.max(24, Math.round(60 * (g.renderScale || 1)))
    // Highest score first so dedup keeps the sharpest peak per slot
    const desc = [...points].sort((a, b) => (b.score || 0) - (a.score || 0))
    const kept = []
    for (const pt of desc) {
        const px = Number.isFinite(pt.px) ? pt.px : Math.round((pt.x / 100) * g.rawWidth)
        const py = Number.isFinite(pt.py) ? pt.py : Math.round((pt.y / 100) * g.rawHeight)
        if (kept.some((k) => Math.hypot(k.px - px, k.py - py) < minDist)) continue
        kept.push({ x: pt.x, y: pt.y, px, py, score: pt.score, imgW: pt.imgW, imgH: pt.imgH })
    }
    kept.sort((a, b) => {
        if (Math.abs(a.py - b.py) > rowTol) return a.py - b.py
        return a.px - b.px
    })
    return kept
}

const _scanStallSlotQueue = async (driver) => {
    if (typeof driver.screenshot === 'function') {
        let buf = null
        try {
            buf = await _captureScreenshotBuffer(driver)
        } catch (_) {
            buf = null
        }
        if (buf) {
            const soldHits = await findCoordinates(buf, _getItemPath(ItemKeys.soldSlot), SlotPositions.quayhang)
            const emptyHits = await findCoordinates(buf, _getItemPath(ItemKeys.emptySellSlot), SlotPositions.quayhang)
            const first = soldHits[0] || emptyHits[0]
            if (first && first.imgW && first.imgH) {
                driver.syncWindowSize?.(first.imgW, first.imgH)
            }
            const gSynced = _getGeometry(driver)
            const soldList = _dedupAndSortStallCoords(soldHits, gSynced).map((coord) => ({ type: 'sold', coord }))
            const emptyList = _dedupAndSortStallCoords(emptyHits, gSynced).map((coord) => ({ type: 'empty', coord }))
            const minDist = Math.max(20, Math.round(40 * (gSynced.renderScale || 1)))
            const filteredEmpty = emptyList.filter(
                (e) => !soldList.some((s) => Math.hypot(s.coord.px - e.coord.px, s.coord.py - e.coord.py) < minDist)
            )
            const queue = [...soldList, ...filteredEmpty]
            if (queue.length > 0) {
                const desc = queue.map((s) => `${s.type}@(${s.coord.px},${s.coord.py},${Number(s.coord.score || 0).toFixed(2)})`).join(' ')
                driver.appendLog?.(`[Bán hàng] Quét quầy: ${soldList.length} đã bán, ${filteredEmpty.length} trống [${desc}]`)
            }
            return queue
        }
    }
    // Fallback for mock drivers without screenshot(): keep single-slot lookup compatible
    const soldSlot = await driver.getCoordinateItemOnScreen(_getItemPath(ItemKeys.soldSlot), SlotPositions.quayhang)
    if (soldSlot !== null) return [{ type: 'sold', coord: soldSlot }]
    const emptySlot = await driver.getCoordinateItemOnScreen(_getItemPath(ItemKeys.emptySellSlot), SlotPositions.quayhang)
    if (emptySlot != null) return [{ type: 'empty', coord: emptySlot }]
    return []
}

const sellItems = async (driver, option, items, mutex, mutex2, removeItems = false, isAds = true, loop = true, skipPrepareOrOpts = false, _retryDepth = 0) => {
    if (!Array.isArray(items) || items.length === 0) {
        return
    }
    const skipPrepare = typeof skipPrepareOrOpts === 'object' && skipPrepareOrOpts !== null
        ? Boolean(skipPrepareOrOpts.skipPrepare)
        : Boolean(skipPrepareOrOpts)
    const maxPrice = typeof skipPrepareOrOpts === 'object' && skipPrepareOrOpts !== null
        ? Boolean(skipPrepareOrOpts.maxPrice)
        : false
    driver.setStep?.('Đang bán hàng')
    if (!skipPrepare) {
        await backToGame(driver)
        await goDownLast(driver)
        await driver.sleep(0.2, { compensate: false })
    }
    const anchors = _getAnchors(driver)
    await _tapAnchor(driver, anchors.sellStallOpenButton)
    await driver.sleep(P('sell.openShopDelay'), { compensate: false })

    await _scrollShopToStart(driver)
    let itemId = _getItemId(items)
    let count = 0
    let cnt = mutex2.value
    let slotQueue = []
    let pickerClosedRetries = 0
    let pickerReopens = 0
    const stallState = {
        lastSaleTime: Date.now(),
        emptyCycles: 0,
        staleRestarts: 0,
        priceMaxedItems: new Set(),
    }
    while (itemId) {
        if (driver.isStopped && driver.isStopped()) break
        if (slotQueue.length === 0) {
            slotQueue = await _scanStallSlotQueue(driver)
        }
        if (slotQueue.length > 0) {
            const slot = slotQueue.shift()
            if (slot.type === 'sold') {
                await _tapCoord(driver, slot.coord)
                await driver.sleep(0.3, { compensate: false })
                await _tapCoord(driver, slot.coord)
                await driver.sleep(P('sell.collectMoneyDelay'), { compensate: false })
            } else {
                await _tapCoord(driver, slot.coord)
                await driver.sleep(P('sell.emptySlotDelay'), { compensate: false })
            }
            // Verify warehouse picker (bando) actually opened BEFORE tapping sellOptions[currentOption],
            // otherwise sellOptions[1] (579,287 on 1280x720) lands directly on stall slot #1 (already selling)!
            let pickerReady = typeof driver.haveItemOnScreen === 'function'
                ? await driver.haveItemOnScreen(_getItemPath(ItemKeys.chuachon), SlotPositions.p2)
                : true
            if (!pickerReady) {
                await driver.sleep(0.4, { compensate: false })
                await _tapCoord(driver, slot.coord)
                await driver.sleep(P('sell.emptySlotDelay'), { compensate: false })
                pickerReady = await driver.haveItemOnScreen(_getItemPath(ItemKeys.chuachon), SlotPositions.p2)
            }
            if (!pickerReady) {
                slotQueue = []
                pickerClosedRetries++
                driver.appendLog?.(`[Bán hàng] Bảng kho chưa mở sau khi bấm ô ${slot.type}@(${slot.coord?.px},${slot.coord?.py}) → không bấm tab, xóa cache quầy (lần ${pickerClosedRetries}).`)
                if (pickerClosedRetries >= 2) {
                    if (pickerReopens >= 2) {
                        driver.appendLog?.(`[Bán hàng] Đã mở lại quầy 2 lần vẫn không mở được bảng kho → thoát lượt bán.`)
                        break
                    }
                    pickerReopens++
                    const ok = await _reopenShop(driver, anchors.sellStallOpenButton, true)
                    if (!ok) break
                    stallState.priceMaxedItems.clear()
                    pickerClosedRetries = 0
                }
                continue
            }
            const currentOption = _getItemOption(items, itemId, option)
            // Always re-select category tab because KVTM can reset the picker back to tab 0 between slots
            await _tapAnchor(driver, anchors.sellOptions[currentOption] || anchors.sellOptions[0])
            await driver.sleep(P('sell.selectSlotDelay'), { compensate: false })
            const beforeSold = mutex2.value
            const sellRes = await _sellSelectedItem(driver, option, items, itemId, isAds, mutex2, maxPrice, stallState, slot)
            itemId = sellRes.nextItemId
            if (sellRes.pickerClosed) {
                slotQueue = []
                pickerClosedRetries++
                if (pickerClosedRetries >= 2) {
                    if (pickerReopens >= 2) {
                        driver.appendLog?.(`[Bán hàng] Đã mở lại quầy 2 lần vẫn không mở được bảng kho → thoát lượt bán.`)
                        break
                    }
                    pickerReopens++
                    const ok = await _reopenShop(driver, anchors.sellStallOpenButton, true)
                    if (!ok) break
                    stallState.priceMaxedItems.clear()
                    pickerClosedRetries = 0
                }
                continue
            }
            pickerClosedRetries = 0
            if (mutex2.value > beforeSold) {
                pickerReopens = 0
                stallState.lastSaleTime = Date.now()
                stallState.emptyCycles = 0
            }
            if (!itemId) break
            continue
        }

        if (isAds) {
            if (cnt == mutex2.value) {
                const chuaqc = await driver.getCoordinateItemOnScreen(_getItemPath(ItemKeys.chuaqc), SlotPositions.quayhang)
                if (chuaqc) {
                    await _tapCoord(driver, chuaqc)
                    await driver.sleep(0.5, { compensate: false })
                    await _tapAnchor(driver, anchors.sellAdsBoostConfirmButton)
                    await driver.sleep(0.5, { compensate: false })
                    await _tapAnchor(driver, anchors.sellAdsBoostCloseButton)
                }
                cnt--
            }
        }
        await driver.sleep(0.2, { compensate: false })
        if (count < 2) {
            slotQueue = []
            const g = _getGeometry(driver)
            const sStart = g.resolvePointToScreen(anchors.sellShelfSwipeLeftStart)
            const sEnd = g.resolvePointToScreen(anchors.sellShelfSwipeLeftEnd)
            await _actionPx(driver, [
                { duration: 0, x: sStart.x, y: sStart.y },
                { duration: P('sell.scrollBackDuration'), x: sEnd.x, y: sEnd.y },
            ])
        }

        await driver.sleep(P('sell.afterScrollDelay'), { compensate: false })

        count++
        if (count > 2) {
            slotQueue = []
            if (removeItems) {
                while (itemId) {
                    await driver.tapItemOnScreen(_getItemPath(ItemKeys.chuaqc), SlotPositions.quayhang)
                    await driver.sleep(0.5, { compensate: false })
                    if (await driver.tapItemOnScreen(_getItemPath(ItemKeys.xoavp), SlotPositions.quayhang)) {
                        await driver.sleep(0.3, { compensate: false })
                        await driver.tapItemOnScreen(_getItemPath(ItemKeys.dongy2), SlotPositions.quayhang)
                        await driver.sleep(0.2, { compensate: false })
                        const soldSlot2 = await driver.getCoordinateItemOnScreen(_getItemPath(ItemKeys.soldSlot), SlotPositions.quayhang)
                        if (soldSlot2 !== null) {
                            await _tapCoord(driver, soldSlot2)
                            await driver.sleep(0.3, { compensate: false })
                            await _tapCoord(driver, soldSlot2)
                            await driver.sleep(P('sell.collectMoneyDelay'), { compensate: false })
                            const currentOption = _getItemOption(items, itemId, option)
                            await _tapAnchor(driver, anchors.sellOptions[currentOption] || anchors.sellOptions[0])
                            await driver.sleep(P('sell.selectSlotDelay'), { compensate: false })
                            itemId = (await _sellSelectedItem(driver, option, items, itemId, isAds, mutex2, maxPrice, stallState, { type: 'sold', coord: soldSlot2 })).nextItemId
                            if (!itemId) break
                            continue
                        }

                        const emptySlot2 = await driver.getCoordinateItemOnScreen(_getItemPath(ItemKeys.emptySellSlot), SlotPositions.quayhang)
                        if (emptySlot2 != null) {
                            await _tapCoord(driver, emptySlot2)
                            await driver.sleep(P('sell.emptySlotDelay'), { compensate: false })
                            const currentOption = _getItemOption(items, itemId, option)
                            await _tapAnchor(driver, anchors.sellOptions[currentOption] || anchors.sellOptions[0])
                            await driver.sleep(P('sell.selectSlotDelay'), { compensate: false })
                            itemId = (await _sellSelectedItem(driver, option, items, itemId, isAds, mutex2, maxPrice, stallState, { type: 'empty', coord: emptySlot2 })).nextItemId
                            if (!itemId) break
                            continue
                        }
                        continue
                    } else {
                        if (await driver.haveItemOnScreen(_getItemPath(ItemKeys.chuachon), SlotPositions.p2)) {
                            await driver.press(KeyCode.BACK)
                        } else {
                            await backToGame(driver)
                            await _tapAnchor(driver, anchors.sellStallOpenButton)
                            await driver.sleep(P('sell.openShopDelay'), { compensate: false })
                            stallState.priceMaxedItems.clear()
                        }
                        break
                    }
                }
            } else if (!loop) {
                stallState.emptyCycles++
                const recovery = await _recoverStaleShop(driver, stallState, {
                    shopAnchor: anchors.sellStallOpenButton,
                    scrollStart: true,
                })
                if (recovery === 'stopped' || recovery === 'max_restarts') {
                    break
                }
                if (recovery === 'refreshed' || recovery === 'restarted') {
                    stallState.priceMaxedItems.clear()
                    slotQueue = []
                    count = 0
                    cnt = mutex2.value
                    continue
                }
                await _scrollShopToStart(driver)
                slotQueue = []
                count = 0
                cnt = mutex2.value
                continue
            }
            if (mutex.value == 1 && _retryDepth < 3 && !(driver.isStopped && driver.isStopped())) {
                return await sellItems(driver, option, items, mutex, mutex2, removeItems, isAds, loop, skipPrepareOrOpts, _retryDepth + 1)
            }
            if (itemId) {
                driver.appendLog?.(`[Bán hàng] Không còn ô trống/đã bán trên 3 trang quầy (loop=${loop}) → kết thúc lượt bán.`)
            }
            break
        }
    }
    driver.accumulatedDelay = 0
    await backToGame(driver)
    driver.accumulatedDelay = 0
}

const sellEventItems = async (driver, itemKey, quantity = 9999, isAds = false, maxPriceOrOpts = false) => {
    const maxPrice = typeof maxPriceOrOpts === 'object' && maxPriceOrOpts !== null
        ? Boolean(maxPriceOrOpts.maxPrice)
        : Boolean(maxPriceOrOpts)
    driver.setStep?.(`Đang bán đồ sự kiện (${itemKey})`)
    await backToGame(driver)
    await goDownLast(driver)
    const anchors = _getAnchors(driver)
    const eventTabAnchor = anchors.sellOptions[SellItemOptions.events]
    const eventShopAnchor = anchors.sellStallOpenButton

    await _tapAnchor(driver, eventShopAnchor)
    await driver.sleep(P('sell.openShopDelay'), { compensate: false })

    let count = 0
    let cnt = 0
    let slotQueue = []
    const stallState = {
        lastSaleTime: Date.now(),
        emptyCycles: 0,
        staleRestarts: 0,
        priceMaxedItems: new Set(),
    }
    while (cnt < quantity) {
        if (driver.isStopped && driver.isStopped()) break
        if (slotQueue.length === 0) {
            slotQueue = await _scanStallSlotQueue(driver)
        }
        if (slotQueue.length > 0) {
            const slot = slotQueue.shift()
            if (slot.type === 'sold') {
                await _tapCoord(driver, slot.coord)
                await driver.sleep(0.3, { compensate: false })
                await _tapCoord(driver, slot.coord)
                await driver.sleep(P('sell.collectMoneyDelay'), { compensate: false })
            } else {
                await _tapCoord(driver, slot.coord)
                await driver.sleep(P('sell.selectSlotDelay'), { compensate: false })
            }
            await _tapAnchor(driver, eventTabAnchor)
            await driver.sleep(P('sell.selectSlotDelay'), { compensate: false })
            const eventItemSlot = await driver.tapItemOnScreen(_getItemPath(itemKey), SlotPositions.bando)
            if (eventItemSlot) {
                driver.appendLog?.(`[Bán sự kiện] Bán ${itemKey}${_formatTappedCoord(driver)}`)
                const wantMaxPrice = Boolean(maxPrice || driver?.maxSellPrice)
                const applyMaxPrice = wantMaxPrice && !stallState.priceMaxedItems.has(itemKey)
                await _sell(driver, isAds, { maxPrice: applyMaxPrice, explicitMaxPrice: true })
                if (applyMaxPrice) stallState.priceMaxedItems.add(itemKey)
                cnt++
                stallState.lastSaleTime = Date.now()
                stallState.emptyCycles = 0
                continue
            } else {
                slotQueue = []
                await driver.press(KeyCode.BACK)
                continue
            }
        }
        if (isAds && count == 0) {
            const chuaqc = await driver.getCoordinateItemOnScreen(_getItemPath(ItemKeys.chuaqc), SlotPositions.quayhang)
            if (chuaqc) {
                await _tapCoord(driver, chuaqc)
                await driver.sleep(0.5, { compensate: false })
                await _tapAnchor(driver, anchors.sellAdsBoostConfirmButton)
                await driver.sleep(0.5, { compensate: false })
                await _tapAnchor(driver, anchors.sellAdsBoostCloseButton)
            }
        }
        await driver.sleep(0.2, { compensate: false })
        if (count < 2) {
            slotQueue = []
            const g = _getGeometry(driver)
            const sStart = g.resolvePointToScreen(anchors.sellShelfSwipeLeftStart)
            const sEnd = g.resolvePointToScreen(anchors.sellShelfSwipeLeftEnd)
            await _actionPx(driver, [
                { duration: 0, x: sStart.x, y: sStart.y },
                { duration: P('sell.eventScrollDuration'), x: sEnd.x, y: sEnd.y },
            ])
        }
        await driver.sleep(P('sell.afterScrollDelay'), { compensate: false })
        count++
        if (count > 2) {
            slotQueue = []
            stallState.emptyCycles++
            const recovery = await _recoverStaleShop(driver, stallState, {
                shopAnchor: eventShopAnchor,
                scrollStart: false,
            })
            if (recovery === 'stopped' || recovery === 'max_restarts') {
                break
            }
            if (recovery === 'waited') {
                const ok = await _reopenShop(driver, eventShopAnchor, false)
                if (!ok) break
                stallState.priceMaxedItems.clear()
            } else if (recovery === 'refreshed' || recovery === 'restarted') {
                stallState.priceMaxedItems.clear()
            }
            count = 0
            continue
        }
    }
    driver.accumulatedDelay = 0
    await backToGame(driver)
    driver.accumulatedDelay = 0
}

const buy8SlotItem = async (driver) => {
    const anchors = _getAnchors(driver)
    await _tapAnchor(driver, anchors.sellStallOpenButton)
    await driver.sleep(0.3, { compensate: false })

    let count = 2
    while (count-- > 0) {
        for (let i = 0; i < anchors.sellSlotList.length; i++) {
            await _tapAnchor(driver, anchors.sellSlotList[i])
        }
    }
    await _tapAnchor(driver, anchors.groundReturnButton)
    await driver.sleep(0.7, { compensate: false })
}

const goFriendHouse = async (driver, index) => {
    const anchors = _getAnchors(driver)
    const idx = Math.max(0, Math.min(anchors.friendHouseList.length - 1, Number(index) || 0))
    await driver.tapItemOnScreen(_getItemPath(ItemKeys.friendHouse), SlotPositions.p3p4)
    await driver.sleep(0.5, { compensate: false })
    await _tapAnchor(driver, anchors.friendHouseList[idx])
    await driver.sleep(P('game.friendVisitDelay'), { compensate: false })
    _resetFloorTracking(driver)
}

const goMyHouse = async (driver) => {
    await driver.tapItemOnScreen(_getItemPath(ItemKeys.myHouse), SlotPositions.p3p4)
    await driver.sleep(P('game.friendVisitDelay'), { compensate: false })
    _resetFloorTracking(driver)
}

const makeEvents = async (driver) => {
    if (await driver.tapItemOnScreen(_getItemPath(ItemKeys.livestockEvents), SlotPositions.p4)) {
        await driver.sleep(2, { compensate: false })
        const g = _getGeometry(driver)
        const anchors = _getAnchors(driver)
        const swipeStart = g.resolvePointToScreen(anchors.makeEventsSwipeStart)
        const swipeEnd = g.resolvePointToScreen(anchors.makeEventsSwipeEnd)
        const dragStart = g.resolvePointToScreen(anchors.makeEventsDragStart)
        const dragEnd = g.resolvePointToScreen(anchors.makeEventsDragEnd)

        for (let i = 0; i < 5; i++) {
            await _tapAnchor(driver, anchors.makeEventsBottomTap)
            await driver.sleep(1, { compensate: false })
        }
        for (let i = 0; i < 2; i++) {
            await _actionPx(driver, [
                { duration: 0, x: swipeStart.x, y: swipeStart.y },
                { duration: 200, x: swipeEnd.x, y: swipeEnd.y },
            ])
        }
        await driver.sleep(1, { compensate: false })
        for (let i = 0; i < 5; i++) {
            await _tapAnchor(driver, anchors.makeEventsItemTap)
            await driver.sleep(1, { compensate: false })
        }
        for (let i = 0; i < 3; i++) {
            await _actionPx(driver, [
                { duration: 0, x: dragStart.x, y: dragStart.y },
                { duration: 100, x: dragEnd.x, y: dragEnd.y },
            ])
            await driver.sleep(1, { compensate: false })
        }
        await backToGame(driver)
        await driver.sleep(1, { compensate: false })
        await backToGame(driver)
    }
}

const haveshoponscreen = async (driver) => {
    const primary = await driver.haveItemOnScreen(_getItemPath(ItemKeys.shopGem), SlotPositions.p3p4)
    if (primary) return true
    const shopBtnPath = _getItemPath(ItemKeys.shopButton)
    if (shopBtnPath && fs.existsSync(shopBtnPath)) {
        return await driver.haveItemOnScreen(shopBtnPath, SlotPositions.p3p4)
    }
    return false
}

let pythonSpawnPromise = null

const ensurePythonServer = async () => {
    const http = require('http')
    const { spawn } = require('child_process')

    const pingServer = () =>
        new Promise((resolvePing) => {
            const req = http
                .get('http://127.0.0.1:5000/ping', (res) => {
                    resolvePing(res.statusCode === 200)
                })
                .on('error', () => resolvePing(false))
            req.setTimeout(1000, () => {
                req.destroy()
                resolvePing(false)
            })
        })

    try {
        const isAlive = await pingServer()
        if (isAlive) return true
    } catch (e) {
        console.error('Lỗi khi ping AI server:', e)
    }

    if (!pythonSpawnPromise) {
        pythonSpawnPromise = new Promise(async (resolvePromise) => {
            try {
                console.log('\n[Tiết kiệm RAM] OCR Server đang tắt. Bắt đầu tự động nạp AI ngầm...')
                const rootDir = resolve(__dirname, '../../../../')
                const exePath = resolve(rootDir, 'ai_server', 'ocr_server', 'ocr_server.exe')

                let spawnCmd
                let spawnArgs
                if (fs.existsSync(exePath)) {
                    spawnCmd = exePath
                    spawnArgs = []
                    console.log(`[AI] Sử dụng EXE: ${exePath}`)
                } else {
                    const pyScript = resolve(__dirname, '../../utils/ocr_server.py')
                    const portablePython = resolve(rootDir, 'python_portable', 'python.exe')
                    const venvPython = resolve(rootDir, '.venv', 'Scripts', 'python.exe')
                    spawnCmd = fs.existsSync(portablePython) ? portablePython : fs.existsSync(venvPython) ? venvPython : 'python'
                    spawnArgs = [pyScript]
                    console.log(`[AI] Sử dụng Python: ${spawnCmd}`)
                }

                let outLog = null
                try {
                    outLog = fs.openSync(resolve(rootDir, 'ocr_server.log'), 'a')
                    const child = spawn(spawnCmd, spawnArgs, {
                        stdio: ['ignore', outLog, outLog],
                        windowsHide: true,
                        cwd: rootDir,
                        env: { ...process.env, PYTHONIOENCODING: 'utf8' },
                    })
                    child.unref()
                } finally {
                    if (outLog !== null) {
                        try {
                            fs.closeSync(outLog)
                        } catch (_) {}
                    }
                }

                const waitLoops = P('ocr.startupWaitLoops')
                for (let i = 0; i < waitLoops; i++) {
                    await new Promise((r) => setTimeout(r, 1000))
                    if (await pingServer()) {
                        console.log('\n[Tiết kiệm RAM] Nạp AI thành công! Tiếp tục quét kho...')
                        resolvePromise(true)
                        return
                    }
                }
                console.error(`\n[Tiết kiệm RAM] Quá ${waitLoops} giây vẫn chưa nạp xong AI!`)
                resolvePromise(false)
            } catch (err) {
                console.error('\n[Tiết kiệm RAM] Lỗi khi cố gắng bật AI:', err)
                resolvePromise(false)
            } finally {
                setTimeout(() => {
                    pythonSpawnPromise = null
                }, 1000)
            }
        })
    }

    try {
        return await pythonSpawnPromise
    } catch (err) {
        console.error('Lỗi trong quá trình chạy pythonSpawnPromise:', err)
        pythonSpawnPromise = null
        return false
    }
}

const shutdownPythonServer = async () => {
    const http = require('http')
    return new Promise((resolveDone) => {
        const req = http
            .get('http://127.0.0.1:5000/exit', () => {
                console.log('\n[Tiết kiệm RAM] Đã gửi lệnh tự huỷ tới Máy chủ AI thành công.')
                resolveDone(true)
            })
            .on('error', () => resolveDone(true))
        req.setTimeout(2000, () => {
            req.destroy()
            resolveDone(true)
        })
    })
}

const readNumbersAndSave = async (driver, type, skipPrepare = false, keepOpen = false, panelAlreadyOpen = false) => {
    driver.setStep?.(`Đang đọc OCR kho ${type}`)
    let ocrRequestFailed = false
    try {
        if (!skipPrepare && !panelAlreadyOpen) {
            await backToGame(driver)
            await goDownLast(driver)
            await driver.sleep(0.5, { compensate: false })
        }
        const anchors = _getAnchors(driver)
        if (!panelAlreadyOpen) {
            await _tapAnchor(driver, anchors.warehouseOpenButton)
            await driver.sleep(0.5, { compensate: false })
        }
        if (type == 1) {
            await _tapAnchor(driver, anchors.warehouseTab1)
            await driver.sleep(1, { compensate: false })
        }
        if (type == 2) {
            await _tapAnchor(driver, anchors.warehouseTab2)
            await driver.sleep(1, { compensate: false })
        }
        const screenshotDataRaw = await driver.screenshot()
        const screenshotBase64 = typeof screenshotDataRaw === 'string'
            ? screenshotDataRaw
            : Buffer.isBuffer(screenshotDataRaw)
                ? screenshotDataRaw.toString('base64')
                : screenshotDataRaw.value || ''

        const g = _getGeometry(driver)
        const ocrRect = g.resolveRegionToScreen(getRoiAnchor(SlotPositions.readkho, g))

        await ensurePythonServer()

        const http = require('http')
        let numbersStr = ''
        try {
            numbersStr = await new Promise((resolvePromise, rejectPromise) => {
                const req = http.request(
                    {
                        hostname: '127.0.0.1',
                        port: 5000,
                        path: '/ocr',
                        method: 'POST',
                        headers: { 'Content-Type': 'application/json' },
                        timeout: P('ocr.requestTimeout'),
                    },
                    (res) => {
                        let body = ''
                        res.on('data', (chunk) => (body += chunk))
                        res.on('end', () => {
                            try {
                                const data = JSON.parse(body)
                                if (data.success) {
                                    resolvePromise(data.text || '')
                                } else {
                                    rejectPromise(new Error(data.error || 'Lỗi không xác định từ OCR Server'))
                                }
                            } catch (err) {
                                rejectPromise(err)
                            }
                        })
                    }
                )

                req.on('error', (e) => {
                    if (e.code === 'ECONNREFUSED') {
                        console.error('\n[LỖI NGHIÊM TRỌNG]: Không thể kết nối tới mô hình AI. Thử lại sau.\n')
                    }
                    rejectPromise(e)
                })
                req.on('timeout', () => {
                    req.destroy()
                    rejectPromise(new Error('Timeout kết nối Python OCR Server'))
                })

                req.write(
                    JSON.stringify({
                        image_base64: screenshotBase64,
                        type: type,
                        device_id: driver.deviceId || 'unknown',
                        crop_rect: {
                            x: ocrRect.left,
                            y: ocrRect.top,
                            w: ocrRect.width,
                            h: ocrRect.height,
                        },
                    })
                )
                req.end()
            })
        } catch (e) {
            ocrRequestFailed = true
            console.error('Lỗi API gọi Python:', e.message)
        }

        console.log(`[OCR RAW] Kho ${type}: "${numbersStr}"`)

        const rawData = numbersStr.replace(/[^0-9\s/]/g, '').trim()
        let denominator = null
        let denominatorFreq = 0

        if (rawData.includes('/')) {
            const slashParts = rawData.split('/')
            const candidates = []
            for (let i = 1; i < slashParts.length; i++) {
                const afterSlash = slashParts[i].trim().split(/\s+/)[0]
                if (afterSlash) candidates.push(afterSlash)
            }
            if (candidates.length > 0) {
                const freqs = {}
                let maxFreq = 0
                for (const c of candidates) {
                    freqs[c] = (freqs[c] || 0) + 1
                    if (freqs[c] > maxFreq) maxFreq = freqs[c]
                }
                const frequentCandidates = candidates.filter((c) => freqs[c] === maxFreq)
                denominator = frequentCandidates.reduce((a, b) => (a.length <= b.length ? a : b))
                denominatorFreq = maxFreq
            }
        }

        if (!denominator) {
            const chunks = rawData.split(/\s+/).filter((c) => c.length > 1)
            if (chunks.length > 1) {
                let suffix = ''
                const minLen = Math.min(...chunks.map((c) => c.length))
                for (let i = 1; i <= minLen; i++) {
                    const char0 = chunks[0][chunks[0].length - i]
                    if (chunks.every((c) => c[c.length - i] === char0)) {
                        suffix = char0 + suffix
                    } else {
                        break
                    }
                }
                if (suffix.length > 0) denominator = suffix
            }
        }

        const spacedData = rawData.replace(/\//g, ' / ')
        const initialTokens = spacedData.split(/\s+/).filter((c) => c)

        const expandedTokens = []
        for (const token of initialTokens) {
            if (token === '/') continue
            if (denominator && token !== denominator) {
                if (token.startsWith(denominator) && token.length > denominator.length) {
                    expandedTokens.push(denominator)
                    expandedTokens.push(token.slice(denominator.length))
                } else if (token.endsWith(denominator) && token.length > denominator.length) {
                    expandedTokens.push(token.slice(0, token.length - denominator.length))
                    expandedTokens.push(denominator)
                } else {
                    expandedTokens.push(token)
                }
            } else {
                expandedTokens.push(token)
            }
        }

        const results = []
        for (let i = 0; i < expandedTokens.length; i += 2) {
            let current = expandedTokens[i]
            let max = expandedTokens[i + 1] || denominator || '0'
            // Cả 3 vật phẩm nâng kho luôn có chung 1 mẫu số max -> sửa lỗi OCR nhầm 1 chữ số (VD: 92/17 -> 92/77)
            if (denominator && denominatorFreq >= 2 && max !== denominator) {
                max = denominator
            }
            if (current.startsWith('0') && current.length > 1) {
                current = '0'
            }
            if (!current) current = '0'
            if (!max) max = '0'
            while (current.length >= 2 && parseInt(current) >= parseInt(max) + 50 && parseInt(max) > 0) {
                if (parseInt(current) / parseInt(max) <= 2) {
                    current = (parseInt(max) + 50).toString()
                    break
                } else {
                    current = current.slice(0, -1)
                }
            }
            results.push(`${current} ${max}`)
        }

        let parsedNumbers = results.join(' ')
        if (!parsedNumbers || parsedNumbers === '') {
            parsedNumbers = '0'
        }

        if (ocrRequestFailed || parsedNumbers === '0') {
            driver._consecutiveOcrErrors = (driver._consecutiveOcrErrors || 0) + 1
            if (driver._consecutiveOcrErrors >= 3) {
                sendAlert('ocrError', {
                    deviceId: driver.deviceId,
                    title: 'Lỗi OCR liên tiếp',
                    message: `Đọc OCR kho ${type} thất bại/trả về rỗng ${driver._consecutiveOcrErrors} lần liên tiếp.`,
                }).catch(() => {})
            }
        } else {
            driver._consecutiveOcrErrors = 0
            stats.recordOcr(driver.deviceId || 'unknown', type, parsedNumbers)
        }

        console.log(`[OCR CLEAN] Output: "${parsedNumbers}"`)

        const dir = resolve(__dirname, `../../../../data_kho`)
        if (!fs.existsSync(dir)) {
            fs.mkdirSync(dir, { recursive: true })
        }
        const safeDevice = sanitizeDeviceId(driver.deviceId || 'unknown')
        const fileName = resolve(dir, `kho_${type}_data_${safeDevice}.txt`)
        fs.writeFileSync(fileName, parsedNumbers, 'utf8')

        if (!keepOpen) {
            await backToGame(driver)
        }

        return parsedNumbers
    } catch (err) {
        console.error(`Error in readNumbersAndSave for type ${type}:`, err)
        return '0'
    }
}

const giaoHangCu = async (driver, gameOptions = {}, loopIndex = 0, skipPrepare = false) => {
    const {
        giaoHangCu,
        giaoHangCuFrequency = 1,
        giaoHangCuDailyFree = false,
        giaoHangCuDailyGem = false,
        giaoHangCuRegular = false,
        giaoHangCuDeleteInvalid = false,
        giaoHangCuReactivateGem = false,
    } = gameOptions

    if (!giaoHangCu) return
    if (loopIndex % giaoHangCuFrequency !== 0) return

    console.log(`[Giao hàng cú] Bắt đầu chạy ở chu kỳ ${loopIndex}...`)
    driver.setStep?.('Đang giao hàng cú')

    if (!skipPrepare) {
        await backToGame(driver)
        await goDownLast(driver)
        await driver.sleep(1, { compensate: false })
    }

    const anchors = _getAnchors(driver)
    await _tapAnchor(driver, anchors.owlOpenButton)
    await driver.sleep(1.5, { compensate: false })

    // 1. Đơn hàng hằng ngày FREE
    if (giaoHangCuDailyFree) {
        console.log(`[Giao hàng cú] Đang xử lý đơn hàng hằng ngày FREE...`)
        let limitCount = 0
        while (limitCount++ < 6) {
            const tichXanhTim = await driver.getCoordinateItemOnScreen(_getItemPath(ItemKeys.ghcTichXanhTim), SlotPositions.giaohangcu)
            if (!tichXanhTim) {
                await driver.sleep(0.1, { compensate: false })
                continue
            }
            await _tapCoord(driver, tichXanhTim)
            await driver.sleep(0.8, { compensate: false })

            const btnGiao = await driver.getCoordinateItemOnScreen(_getItemPath(ItemKeys.ghcGiaoHang), SlotPositions.kimcuongcu)
            if (!btnGiao) {
                const btnBan = await driver.getCoordinateItemOnScreen(_getItemPath(ItemKeys.ghcBan), SlotPositions.kimcuongcu)
                if (btnBan) {
                    await _tapCoord(driver, btnBan)
                    await driver.sleep(0.5, { compensate: false })
                    let retryCount = 0
                    let delivered = false
                    while (retryCount++ < 20) {
                        const giaoHang = await driver.getCoordinateItemOnScreen(_getItemPath(ItemKeys.ghcGiaoHang), SlotPositions.kimcuongcu)
                        if (giaoHang) {
                            delivered = true
                            await _tapCoord(driver, giaoHang)
                            await driver.sleep(1, { compensate: false })
                            break
                        }
                        await driver.sleep(0.5, { compensate: false })
                    }
                    if (delivered) continue
                }
                break
            } else {
                await _tapCoord(driver, btnGiao)
                await driver.sleep(1, { compensate: false })
            }
        }
    }

    // 1b. Đơn hàng hằng ngày KIM CƯƠNG
    if (giaoHangCuDailyGem) {
        console.log(`[Giao hàng cú] Đang xử lý đơn hàng hằng ngày bằng KIM CƯƠNG...`)
        let limitCount = 0
        while (limitCount++ < 18) {
            const tichXanhTim = await driver.getCoordinateItemOnScreen(_getItemPath(ItemKeys.ghcTichXanhTim), SlotPositions.giaohangcu)
            if (!tichXanhTim) {
                await driver.sleep(0.1, { compensate: false })
                continue
            }
            await _tapCoord(driver, tichXanhTim)
            await driver.sleep(0.8, { compensate: false })

            const isGem = await driver.getCoordinateItemOnScreen(_getItemPath(ItemKeys.ghcKimCuong), SlotPositions.kimcuongcu)
            if (isGem) {
                await _tapCoord(driver, isGem)
                await driver.sleep(0.2, { compensate: false })
            }
            const btnGiao = await driver.getCoordinateItemOnScreen(_getItemPath(ItemKeys.ghcGiaoHang), SlotPositions.kimcuongcu)
            if (!btnGiao) {
                const btnBan = await driver.getCoordinateItemOnScreen(_getItemPath(ItemKeys.ghcBan), SlotPositions.kimcuongcu)
                if (btnBan) {
                    await _tapCoord(driver, btnBan)
                    await driver.sleep(0.5, { compensate: false })
                    let retryCount = 0
                    let delivered = false
                    while (retryCount++ < 20) {
                        const giaoHang = await driver.getCoordinateItemOnScreen(_getItemPath(ItemKeys.ghcGiaoHang), SlotPositions.kimcuongcu)
                        if (giaoHang) {
                            delivered = true
                            await _tapCoord(driver, giaoHang)
                            await driver.sleep(0.5, { compensate: false })
                            break
                        }
                        await driver.sleep(0.5, { compensate: false })
                    }
                    if (delivered) continue
                }
                break
            } else {
                await _tapCoord(driver, btnGiao)
                await driver.sleep(0.5, { compensate: false })
            }
        }
    }

    // 2. Đơn hàng thường
    if (giaoHangCuRegular) {
        console.log(`[Giao hàng cú] Đang xử lý đơn hàng thường...`)
        let limitCount = 0
        let tichxanhcount = 0
        while (limitCount++ < 20) {
            const tichXanh = await driver.getCoordinateItemOnScreen(_getItemPath(ItemKeys.ghcTichXanh), SlotPositions.giaohangcu)
            if (!tichXanh) {
                await driver.sleep(0.1, { compensate: false })
                if (tichxanhcount++ > 5) break
                continue
            }
            tichxanhcount = 0

            for (let i = 0; i < 3; i++) {
                await _tapCoord(driver, tichXanh)
                await driver.sleep(0.1, { compensate: false })
            }

            let btnGiao = null
            for (let retry = 0; retry < 5; retry++) {
                btnGiao = await driver.getCoordinateItemOnScreen(_getItemPath(ItemKeys.ghcGiaoHang), SlotPositions.kimcuongcu)
                if (!btnGiao) {
                    const btnBan = await driver.getCoordinateItemOnScreen(_getItemPath(ItemKeys.ghcBan), SlotPositions.kimcuongcu)
                    if (btnBan) {
                        await _tapCoord(driver, btnBan)
                        await driver.sleep(0.5, { compensate: false })
                        let retryCount = 0
                        while (retryCount++ < 20) {
                            const giaoHang = await driver.getCoordinateItemOnScreen(_getItemPath(ItemKeys.ghcGiaoHang), SlotPositions.kimcuongcu)
                            if (giaoHang) {
                                btnGiao = giaoHang
                                await driver.sleep(0.25, { compensate: false })
                                break
                            }
                            await driver.sleep(0.5, { compensate: false })
                        }
                        if (btnGiao) break
                    } else break
                } else break
                await driver.sleep(0.2, { compensate: false })
            }

            if (btnGiao) {
                await _tapCoord(driver, btnGiao)
                await driver.sleep(1, { compensate: false })
            } else {
                await driver.sleep(0.5, { compensate: false })
            }
        }
    }

    // 3. Hủy đơn thường không hợp lệ
    if (giaoHangCuDeleteInvalid) {
        console.log(`[Giao hàng cú] Đang xử lý hủy đơn hàng thường không hợp lệ...`)
        let limitCount = 0
        while (limitCount++ < 8) {
            const donThuong = await driver.getCoordinateItemOnScreen(_getItemPath(ItemKeys.ghcDonThuong), SlotPositions.giaohangcu)
            if (!donThuong) {
                await driver.sleep(0.1, { compensate: false })
                continue
            }
            for (let i = 0; i < 3; i++) {
                await _tapCoord(driver, donThuong)
                await driver.sleep(0.1, { compensate: false })
            }
            for (let retry = 0; retry < 5; retry++) {
                const btnHuy = await driver.getCoordinateItemOnScreen(_getItemPath(ItemKeys.ghcHuy), SlotPositions.kimcuongcu)
                if (btnHuy) {
                    await _tapCoord(driver, btnHuy)
                    await driver.sleep(0.8, { compensate: false })
                    break
                }
                await driver.sleep(0.5, { compensate: false })
            }
        }
    }

    // 4. Kích hoạt lại đơn đang chờ bằng kim cương
    if (giaoHangCuReactivateGem) {
        console.log(`[Giao hàng cú] Đang xử lý kích hoạt lại đơn hàng thường đang chờ...`)
        let limitCount = 0
        while (limitCount++ < 8) {
            const dangCho = await driver.getCoordinateItemOnScreen(_getItemPath(ItemKeys.ghcDangCho), SlotPositions.giaohangcu)
            if (!dangCho) break

            for (let i = 0; i < 3; i++) {
                await _tapCoord(driver, dangCho)
                await driver.sleep(0.1, { compensate: false })
            }
            for (let retry = 0; retry < 5; retry++) {
                const btnKimCuong = await driver.getCoordinateItemOnScreen(_getItemPath(ItemKeys.ghcKimCuong), SlotPositions.kimcuongcu)
                if (btnKimCuong) {
                    await _tapCoord(driver, btnKimCuong)
                    await driver.sleep(0.8, { compensate: false })
                    break
                }
                await driver.sleep(0.5, { compensate: false })
            }
        }
    }

    // 5. Nhờ Acc phụ cấp đồ cho đơn thường đang thiếu (tùy chọn, mặc định tắt)
    if (gameOptions.giaoHangCuUseSupplier && gameOptions.supplierDeviceId) {
        console.log(`[Giao hàng cú] Đang kiểm tra đơn thường thiếu đồ để nhờ Acc phụ...`)
        let attempts = 0
        while (attempts++ < 3) {
            if (driver.isStopped && driver.isStopped()) break
            const donThuong = await driver.getCoordinateItemOnScreen(_getItemPath(ItemKeys.ghcDonThuong), SlotPositions.giaohangcu)
            if (!donThuong) break
            await _tapCoord(driver, donThuong)
            await driver.sleep(0.7, { compensate: false })

            const g = _getGeometry(driver)
            const detailRect = getOwlDetailRect(g)
            const scale = g.renderScale
            const buf = await _captureScreenshotBuffer(driver)
            if (!buf) break
            const allSlots = await detectOwlDynamicSlots(buf, detailRect, scale)
            if (allSlots.length === 0) {
                const btnGiao = await driver.getCoordinateItemOnScreen(_getItemPath(ItemKeys.ghcGiaoHang), SlotPositions.kimcuongcu)
                if (btnGiao) {
                    await _tapCoord(driver, btnGiao)
                    await driver.sleep(1, { compensate: false })
                }
                continue
            }

            await ensurePythonServer()
            const analysis = await analyzeOrderSlots(buf, allSlots, {
                source: 'owl',
                scales: [0.65, 0.72, 0.79, 0.86, 0.93].map((v) => Number((v * g.renderScale).toFixed(3))),
            })
            if (analysis.unknownSlots.length > 0 || analysis.errorSlots.length > 0) {
                driver.appendLog?.(`[Giao hàng cú] Bỏ qua đơn do có ${analysis.unknownSlots.length} icon lạ / ${analysis.errorSlots.length} lỗi OCR.`)
                break
            }
            if (analysis.missingItems.length === 0) break

            const tradeRes = await fulfillShortageViaSupplier(driver, gameOptions, analysis, 'owl')
            await _tapAnchor(driver, anchors.owlOpenButton)
            await driver.sleep(1.2, { compensate: false })
            if (tradeRes.ok) {
                const reDon = await driver.getCoordinateItemOnScreen(_getItemPath(ItemKeys.ghcDonThuong), SlotPositions.giaohangcu)
                if (reDon) {
                    await _tapCoord(driver, reDon)
                    await driver.sleep(0.6, { compensate: false })
                }
                const btnGiao = await driver.getCoordinateItemOnScreen(_getItemPath(ItemKeys.ghcGiaoHang), SlotPositions.kimcuongcu)
                if (btnGiao) {
                    await _tapCoord(driver, btnGiao)
                    await driver.sleep(1, { compensate: false })
                }
            } else {
                const policy = gameOptions.onMissingPolicy || 'hybrid'
                if (policy === 'cancel' || policy === 'hybrid') {
                    await _tapAnchor(driver, anchors.owlDeleteButton)
                    await driver.sleep(0.8, { compensate: false })
                }
                break
            }
        }
    }

    await backToGame(driver)
}

const _captureScreenshotBuffer = async (driver) => {
    const raw = await driver.screenshot()
    if (!raw) return null
    if (Buffer.isBuffer(raw)) return raw
    const b64 = typeof raw === 'string' ? raw : raw.value || ''
    return b64 ? Buffer.from(b64, 'base64') : null
}

const goFriendHouseByConfig = async (driver, gameOptions = {}) => {
    const anchors = _getAnchors(driver)
    const tab = gameOptions.friendTab === 'facebook' ? 'facebook' : 'friends'
    // UI uses 1-based slot (default 1); code array index is 0-based
    const uiSlot = Math.max(1, Math.min(anchors.friendHouseList.length, Math.round(Number(gameOptions.friendSlot) || 1)))
    const idx = uiSlot - 1

    await driver.tapItemOnScreen(_getItemPath(ItemKeys.friendHouse), SlotPositions.p3p4)
    await driver.sleep(0.6, { compensate: false })
    if (tab === 'facebook' && anchors.friendsTabFacebook) {
        await _tapAnchor(driver, anchors.friendsTabFacebook)
        await driver.sleep(0.5, { compensate: false })
    } else if (anchors.friendsTabFriends) {
        await _tapAnchor(driver, anchors.friendsTabFriends)
        await driver.sleep(0.4, { compensate: false })
    }
    // Always scroll friend list to start (index 0) because KVTM may open mid-list near player's level
    const gFr = _getGeometry(driver)
    const rowY = gFr.resolvePointToScreen(anchors.friendHouseList[0]).y
    const startX = Math.round(gFr.rawWidth * 0.16)
    const endX = Math.round(gFr.rawWidth * 0.86)
    for (let s = 0; s < 3; s++) {
        await _actionPx(driver, [
            { duration: 0, x: startX, y: rowY },
            { duration: 250, x: endX, y: rowY },
        ])
        await driver.sleep(0.3, { compensate: false })
    }
    await _tapAnchor(driver, anchors.friendHouseList[idx])
    await driver.sleep(P('game.friendVisitDelay'), { compensate: false })
    _resetFloorTracking(driver)
}

const _findNearestStallSlotIndex = (driver, coord) => {
    const g = _getGeometry(driver)
    const anchors = _getAnchors(driver)
    const target = _coordToPx(driver, coord)
    let bestIdx = 0
    let bestDist = Infinity
    for (let i = 0; i < anchors.sellSlotList.length; i++) {
        const pt = g.resolvePointToScreen(anchors.sellSlotList[i])
        const d = Math.hypot(pt.x - target.x, pt.y - target.y)
        if (d < bestDist) {
            bestDist = d
            bestIdx = i
        }
    }
    return bestIdx
}

const _swipeStallPage = async (driver, direction = 'left') => {
    const g = _getGeometry(driver)
    const anchors = _getAnchors(driver)
    const startA = direction === 'right' ? anchors.sellShelfSwipeRightStart : anchors.sellShelfSwipeLeftStart
    const endA = direction === 'right' ? anchors.sellShelfSwipeRightEnd : anchors.sellShelfSwipeLeftEnd
    const sStart = g.resolvePointToScreen(startA)
    const sEnd = g.resolvePointToScreen(endA)
    await _actionPx(driver, [
        { duration: 0, x: sStart.x, y: sStart.y },
        { duration: P('sell.scrollShopDuration'), x: sEnd.x, y: sEnd.y },
    ])
    await driver.sleep(P('sell.afterScrollDelay'), { compensate: false })
}

/**
 * Locate the bright-green "Đóng bao hàng" / "Đóng thùng hàng" confirmation button
 * inside a Truck or Airship popup modal (immune to grass & digits across all resolutions).
 */
const findGreenPackConfirmButton = async (screenshotBuf, geometry = null) => {
    if (!screenshotBuf) return null
    const img = Buffer.isBuffer(screenshotBuf) ? await Jimp.read(screenshotBuf) : screenshotBuf
    const w = img.bitmap.width
    const h = img.bitmap.height
    const data = img.bitmap.data
    const g = geometry || createGeometry(w, h)
    const scale = g.renderScale || 1
    const minRun = Math.max(45, Math.round(75 * scale))
    const maxGap = Math.max(10, Math.round(18 * scale))
    const minH = Math.max(10, Math.round(14 * scale))

    const isBtnGreen = (r, gVal, b) => gVal >= 165 && r < 115 && b < 55 && gVal - r >= 90

    const yStart = Math.round(h * 0.14)
    const yEnd = Math.round(h * 0.85)
    const xStart = Math.round(w * 0.08)
    const xEnd = Math.round(w * 0.90)

    const hitRows = []
    for (let y = yStart; y < yEnd; y++) {
        let bestRun = 0
        let bestX0 = 0
        let bestX1 = 0
        let run = 0
        let gap = 0
        let sx = -1
        for (let x = xStart; x < xEnd; x++) {
            const i = (y * w + x) * 4
            if (isBtnGreen(data[i], data[i + 1], data[i + 2])) {
                if (sx === -1) sx = x
                run++
                gap = 0
                if (run > bestRun) {
                    bestRun = run
                    bestX0 = sx
                    bestX1 = x
                }
            } else if (sx !== -1) {
                gap++
                if (gap > maxGap) {
                    sx = -1
                    run = 0
                    gap = 0
                }
            }
        }
        if (bestRun >= minRun) {
            hitRows.push({ y, x0: bestX0, x1: bestX1 })
        }
    }
    if (hitRows.length < minH) return null
    const minY = hitRows[0].y
    const maxY = hitRows[hitRows.length - 1].y
    const avgX0 = hitRows.reduce((s, r) => s + r.x0, 0) / hitRows.length
    const avgX1 = hitRows.reduce((s, r) => s + r.x1, 0) / hitRows.length
    const btnX0 = Math.max(0, Math.round(avgX0) - 8)
    const btnX1 = Math.min(w - 1, Math.round(avgX1) + 8)
    const btnY0 = Math.max(0, minY - 6)
    const btnY1 = Math.min(h - 1, maxY + 6)

    // Hard safety guard: NEVER tap a green button containing a magenta/pink Gem (KC) icon!
    let gemPixels = 0
    for (let y = btnY0; y <= btnY1; y++) {
        for (let x = btnX0; x <= btnX1; x++) {
            const i = (y * w + x) * 4
            const r = data[i]
            const gVal = data[i + 1]
            const b = data[i + 2]
            if (r >= 185 && gVal <= 105 && b >= 175 && r - gVal >= 85 && b - gVal >= 75) {
                gemPixels++
            }
        }
    }
    if (gemPixels >= Math.max(8, Math.round(12 * scale))) {
        return { blockedGem: true, gemPixels, x: Math.round((avgX0 + avgX1) / 2), y: Math.round((minY + maxY) / 2) }
    }

    return {
        blockedGem: false,
        x: Math.round((avgX0 + avgX1) / 2),
        y: Math.round((minY + maxY) / 2),
        w: Math.round(avgX1 - avgX0),
        h: maxY - minY + 1,
    }
}

const _deliverReadySlots = async (driver, slotSpecs, readyIndices = []) => {
    const g = _getGeometry(driver)
    let packed = 0
    for (const idx of readyIndices) {
        if (driver.isStopped && driver.isStopped()) break
        const spec = slotSpecs.find((s) => s.index === idx)
        if (!spec) continue
        await _tapPx(driver, spec.tap.x, spec.tap.y)
        await driver.sleep(0.55, { compensate: false })
        const buf = await _captureScreenshotBuffer(driver)
        const confirmBtn = await findGreenPackConfirmButton(buf, g)
        if (!confirmBtn) continue
        if (confirmBtn.blockedGem) {
            driver.appendLog?.(`[Đơn hàng] Chặn bấm nút xanh có biểu tượng KC (${confirmBtn.gemPixels}px) ở ô #${idx + 1}.`)
            continue
        }
        await _tapPx(driver, confirmBtn.x, confirmBtn.y)
        await driver.sleep(0.55, { compensate: false })
        packed++
    }
    return packed
}

const _tapFinalDeliverIfGreen = async (driver, deliverAnchor, sourceLabel) => {
    const g = _getGeometry(driver)
    const buf = await _captureScreenshotBuffer(driver)
    if (!buf) return false
    const img = await Jimp.read(buf)
    const pt = g.resolvePointToScreen(deliverAnchor)
    const rx = Math.max(0, pt.x - Math.round(90 * (g.renderScale || 1)))
    const ry = Math.max(0, pt.y - Math.round(30 * (g.renderScale || 1)))
    const rw = Math.min(img.bitmap.width - rx, Math.round(180 * (g.renderScale || 1)))
    const rh = Math.min(img.bitmap.height - ry, Math.round(60 * (g.renderScale || 1)))
    if (rw < 20 || rh < 15) return false
    const crop = img.clone().crop(rx, ry, rw, rh)
    const d = crop.bitmap.data
    let greenPx = 0
    for (let i = 0; i < d.length; i += 4) {
        if (d[i + 1] >= 165 && d[i] < 115 && d[i + 2] < 55 && d[i + 1] - d[i] >= 90) greenPx++
    }
    if (greenPx >= Math.max(120, Math.round(300 * (g.renderScale || 1)))) {
        driver.appendLog?.(`[${sourceLabel}] Đủ 100% bao -> bấm Giao hàng!`)
        await _tapPx(driver, pt.x, pt.y)
        await driver.sleep(1.0, { compensate: false })
        return true
    }
    return false
}

/**
 * Detect the green "Gem Skip Cooldown" button inside the Truck/Airship cooldown modal
 * by locating the pink diamond gem cluster sitting inside a green button box.
 * Returns the exact button center around the gem icon (never shifted by green modal headers).
 */
const findGemSkipButton = async (screenshotBuf, geometry = null) => {
    if (!screenshotBuf) return null
    const img = Buffer.isBuffer(screenshotBuf) ? await Jimp.read(screenshotBuf) : screenshotBuf
    const w = img.bitmap.width
    const h = img.bitmap.height
    const data = img.bitmap.data
    const g = geometry || createGeometry(w, h)
    const scale = g.renderScale || 1

    const isGemPx = (r, gv, b) => r >= 185 && gv <= 105 && b >= 175 && r - gv >= 85 && b - gv >= 75
    const isBtnGreen = (r, gv, b) => gv >= 165 && r < 115 && b < 55 && gv - r >= 90

    // Cooldown modal gem button lives in the middle/right half (y: 22%..62%, x: 52%..92%)
    const x0 = Math.round(w * 0.52)
    const x1 = Math.round(w * 0.92)
    const y0 = Math.round(h * 0.22)
    const y1 = Math.round(h * 0.62)

    let sumX = 0
    let sumY = 0
    let gemCount = 0
    let minGX = w
    let maxGX = -1
    let minGY = h
    let maxGY = -1

    for (let y = y0; y < y1; y++) {
        for (let x = x0; x < x1; x++) {
            const i = (y * w + x) * 4
            if (isGemPx(data[i], data[i + 1], data[i + 2])) {
                // Must sit on or right next to a bright-green button pixel (rejects top-left HUD gem or random pink)
                let nearGreen = false
                const pad = Math.max(8, Math.round(14 * scale))
                for (let oy = -pad; oy <= pad && !nearGreen; oy += 4) {
                    const ny = y + oy
                    if (ny < 0 || ny >= h) continue
                    for (let ox = -pad; ox <= pad; ox += 4) {
                        const nx = x + ox
                        if (nx < 0 || nx >= w) continue
                        const ni = (ny * w + nx) * 4
                        if (isBtnGreen(data[ni], data[ni + 1], data[ni + 2])) {
                            nearGreen = true
                            break
                        }
                    }
                }
                if (!nearGreen) continue
                sumX += x
                sumY += y
                gemCount++
                if (x < minGX) minGX = x
                if (x > maxGX) maxGX = x
                if (y < minGY) minGY = y
                if (y > maxGY) maxGY = y
            }
        }
    }

    const minGemPx = Math.max(30, Math.round(60 * scale * scale))
    if (gemCount < minGemPx) return null
    const cx = Math.round(sumX / gemCount)
    const cy = Math.round(sumY / gemCount)
    // Shift slightly right to hit the horizontal center of the [gem | cost] button
    return {
        x: Math.min(w - 1, cx + Math.round(16 * scale)),
        y: cy,
        gemX: cx,
        gemY: cy,
        gemCount,
        bbox: { x: minGX, y: minGY, w: maxGX - minGX + 1, h: maxGY - minGY + 1 },
    }
}

const _handleOrderGemCooldownIfEnabled = async (driver, gameOptions, sourceLabel) => {
    if (!gameOptions.useGemSkipCooldown) return false
    const g = _getGeometry(driver)
    const buf = await _captureScreenshotBuffer(driver)
    const gemBtn = await findGemSkipButton(buf, g)
    if (!gemBtn) {
        driver.appendLog?.(`[${sourceLabel}] Không thấy nút KC bỏ qua hồi chiêu.`)
        return false
    }
    driver.appendLog?.(`[${sourceLabel}] Đang bấm nút KC bỏ qua hồi chiêu tại (${gemBtn.x}, ${gemBtn.y}).`)
    await _tapPx(driver, gemBtn.x, gemBtn.y)
    await driver.sleep(0.8, { compensate: false })
    return true
}

const fulfillShortageViaSupplier = async (driver, gameOptions = {}, analysis = {}, source = 'order') => {
    const supplierId = gameOptions.supplierDeviceId
    if (!supplierId || !analysis.missingItems || analysis.missingItems.length === 0) {
        return { ok: false, state: TradeState.OUT_OF_STOCK, reason: 'missing_supplier_or_items' }
    }
    const timeoutMs = (Number(P('trade.waitTimeoutSec')) || 90) * 1000
    driver.setStep?.(`[${source}] Đang chờ Acc phụ (${supplierId}) cấp ${analysis.missingItems.length} món...`)
    driver.appendLog?.(`[Trade:${source}] Gửi yêu cầu tới ${supplierId}: ${analysis.missingItems.map((m) => `${m.itemKey} x${m.totalMissing}`).join(', ')}`)

    const ready = await tradeCoordinator.requestSupply({
        mainId: driver.deviceId || 'unknown',
        supplierId,
        source,
        items: analysis.missingItems,
        timeoutMs,
        isStopped: () => Boolean(driver.isStopped && driver.isStopped()),
    })

    if (!ready || ready.state !== TradeState.READY || !Array.isArray(ready.listedSlots) || ready.listedSlots.length === 0) {
        const state = ready ? ready.state : TradeState.TIMEOUT
        driver.appendLog?.(`[Trade:${source}] Acc phụ không cấp đủ (${state}): ${ready?.error || ''}`)
        return { ok: false, state, outOfStock: ready?.outOfStock || [], error: ready?.error }
    }

    tradeCoordinator.markMainBuying(ready.id)
    let bought = 0
    try {
        driver.setStep?.(`[${source}] Sang nhà Acc phụ mua ${ready.listedSlots.length} ô...`)
        await backToGame(driver)
        await goFriendHouseByConfig(driver, gameOptions)

        // Wait until friend garden fully renders (my-house / "Quay về" button visible)
        for (let w = 0; w < 10; w++) {
            if (driver.isStopped && driver.isStopped()) break
            if (await driver.haveItemOnScreen(_getItemPath(ItemKeys.myHouse), SlotPositions.p3p4)) break
            await driver.sleep(0.5, { compensate: false })
        }

        const anchors = _getAnchors(driver)
        await _tapAnchor(driver, anchors.sellStallOpenButton)
        await driver.sleep(P('sell.openShopDelay'), { compensate: false })

        const sortedSlots = [...ready.listedSlots].sort((a, b) => (a.pageIndex || 0) - (b.pageIndex || 0))
        if (sortedSlots.some((s) => (Number(s.pageIndex) || 0) > 0)) {
            await _scrollShopToStart(driver)
        }

        let currentPage = 0
        const retries = Math.max(1, Math.min(5, Math.round(Number(P('trade.buyRetryPerSlot')) || 2)))
        for (const slot of sortedSlots) {
            if (driver.isStopped && driver.isStopped()) break
            const targetPage = Math.max(0, Number(slot.pageIndex) || 0)
            while (currentPage < targetPage) {
                await _swipeStallPage(driver, 'left')
                currentPage++
            }
            while (currentPage > targetPage) {
                await _swipeStallPage(driver, 'right')
                currentPage--
            }
            const slotAnchor = anchors.sellSlotList[slot.slotIndex] || anchors.sellSlotList[0]
            for (let r = 0; r < retries; r++) {
                await _tapAnchor(driver, slotAnchor)
                await driver.sleep(0.35, { compensate: false })
            }
            bought++
            driver.appendLog?.(`[Trade:${source}] Mua ô #${slot.slotIndex + 1} (trang ${targetPage + 1}): ${slot.itemKey} x${slot.qty}`)
        }

        await backToGame(driver)
        await goMyHouse(driver)
        tradeCoordinator.reportMainDone(ready.id, { bought })
        return {
            ok: ready.outOfStock.length === 0 && bought > 0,
            partial: bought > 0 && ready.outOfStock.length > 0,
            state: TradeState.DONE,
            bought,
            outOfStock: ready.outOfStock || [],
        }
    } catch (err) {
        tradeCoordinator.reportMainAborted(ready.id, err.message || String(err))
        await goMyHouse(driver).catch(() => {})
        return { ok: false, state: TradeState.ABORTED, error: err.message || String(err) }
    }
}

const _runGridOrderFlow = async (driver, gameOptions, skipPrepare, cfg) => {
    const { source, label, openAnchor, closeAnchor, cancelAnchor, getSlotsFn, getSlotsAsyncFn, policy } = cfg
    driver.setStep?.(`Đang kiểm tra ${label}`)
    if (!skipPrepare) {
        await backToGame(driver)
        await goDownLast(driver)
        await driver.sleep(0.8, { compensate: false })
    }

    const g = _getGeometry(driver)
    const anchors = _getAnchors(driver)

    await _tapAnchor(driver, anchors[openAnchor])
    await driver.sleep(1.2, { compensate: false })

    const buf = await _captureScreenshotBuffer(driver)
    if (!buf) {
        await _tapAnchor(driver, anchors[closeAnchor])
        return
    }

    const dynamicSpecs = typeof getSlotsAsyncFn === 'function' ? await getSlotsAsyncFn(buf, g) : null
    const slotSpecs = dynamicSpecs && dynamicSpecs.length > 0 ? dynamicSpecs : getSlotsFn(g)

    const hasRed = await (async () => {
        // Quick pre-check: only spin up Python OCR if any slot actually needs OCR
        const analysis = await analyzeOrderSlots(buf, slotSpecs, {
            source,
            ocrBatchFn: async () => { throw new Error('__NEED_OCR__') },
            saveUnknown: false,
        })
        return { analysis, needOcr: analysis.errorSlots.some((e) => e.reason === 'ocr_failed') }
    })()

    let analysis = hasRed.analysis
    if (hasRed.needOcr) {
        await ensurePythonServer()
        analysis = await analyzeOrderSlots(buf, slotSpecs, { source })
    }

    driver.appendLog?.(`[${label}] Xanh=${analysis.readySlots.length}, Thiếu=${analysis.missingItems.length}, Icon lạ=${analysis.unknownSlots.length}, Lỗi OCR=${analysis.errorSlots.length}`)

    if (analysis.missingItems.length === 0 && analysis.unknownSlots.length === 0 && analysis.errorSlots.length === 0) {
        if (analysis.readySlots.length > 0) {
            await _deliverReadySlots(driver, slotSpecs, analysis.readySlots)
            await driver.sleep(0.6, { compensate: false })
            await _tapFinalDeliverIfGreen(driver, anchors[cancelAnchor], label)
            await _handleOrderGemCooldownIfEnabled(driver, gameOptions, label)
        }
        await _tapAnchor(driver, anchors[closeAnchor])
        await backToGame(driver)
        return
    }

    if (analysis.unknownSlots.length > 0 || analysis.errorSlots.length > 0) {
        driver.appendLog?.(`[${label}] Phát hiện ${analysis.unknownSlots.length} icon lạ / ${analysis.errorSlots.length} lỗi OCR -> bỏ qua chuyến để không hủy nhầm.`)
        await _tapAnchor(driver, anchors[closeAnchor])
        await backToGame(driver)
        return
    }

    let fulfilled = false
    if (gameOptions.tradeEnabled && gameOptions.supplierDeviceId && analysis.missingItems.length > 0) {
        const tradeRes = await fulfillShortageViaSupplier(driver, gameOptions, analysis, source)
        fulfilled = Boolean(tradeRes.ok)
        if (fulfilled) {
            await _tapAnchor(driver, anchors[openAnchor])
            await driver.sleep(1.2, { compensate: false })
            await _deliverReadySlots(driver, slotSpecs, slotSpecs.map((s) => s.index))
            await driver.sleep(0.6, { compensate: false })
            await _tapFinalDeliverIfGreen(driver, anchors[cancelAnchor], label)
            await _handleOrderGemCooldownIfEnabled(driver, gameOptions, label)
            await _tapAnchor(driver, anchors[closeAnchor])
            await backToGame(driver)
            return
        }
        // Re-open panel to apply cancel/skip policy if trade failed
        await _tapAnchor(driver, anchors[openAnchor])
        await driver.sleep(1.0, { compensate: false })
    }

    if (policy === 'cancel' || policy === 'hybrid') {
        driver.appendLog?.(`[${label}] Không đủ hàng -> Hủy chuyến (chế độ ${policy}).`)
        await _tapAnchor(driver, anchors[cancelAnchor])
        await driver.sleep(0.8, { compensate: false })
        await _handleOrderGemCooldownIfEnabled(driver, gameOptions, label)
    } else {
        if (analysis.readySlots.length > 0) {
            await _deliverReadySlots(driver, slotSpecs, analysis.readySlots)
            await driver.sleep(0.5, { compensate: false })
        }
        await _tapAnchor(driver, anchors[closeAnchor])
    }
    await backToGame(driver)
}

const xeBo = async (driver, gameOptions = {}, loopIndex = 0, skipPrepare = false) => {
    if (!gameOptions.xeBo) return
    if (loopIndex % (gameOptions.xeBoFrequency || 1) !== 0) return
    await _runGridOrderFlow(driver, gameOptions, skipPrepare, {
        source: 'truck',
        label: 'Xe bò',
        openAnchor: 'truckOpenButton',
        closeAnchor: 'truckCloseButton',
        cancelAnchor: 'truckCancelButton',
        getSlotsFn: getTruckSlotSpecs,
        policy: gameOptions.xeBoOnMissing || 'hybrid',
    })
}

const khinhKhiCau = async (driver, gameOptions = {}, loopIndex = 0, skipPrepare = false) => {
    if (!gameOptions.khinhKhiCau) return
    if (loopIndex % (gameOptions.khinhKhiCauFrequency || 1) !== 0) return
    await _runGridOrderFlow(driver, gameOptions, skipPrepare, {
        source: 'airship',
        label: 'Khinh khí cầu',
        openAnchor: 'airshipOpenButton',
        closeAnchor: 'airshipCloseButton',
        cancelAnchor: 'airshipCancelButton',
        getSlotsFn: getAirshipSlotSpecs,
        getSlotsAsyncFn: async (buf, g) => {
            return await detectAirshipDynamicSlots(buf, getAirshipShelfRect(g), g.renderScale)
        },
        policy: gameOptions.khinhKhiCauOnMissing || 'hybrid',
    })
}

const FOX_OVERLAY_PATH = resolve(__dirname, './icons_ui/fox-overlay.png')

const _toSobelEdgeMat = (jimpImg) => {
    const rgba = cv.matFromImageData(jimpImg.bitmap)
    const gray = new cv.Mat()
    const gx = new cv.Mat()
    const gy = new cv.Mat()
    const mag = new cv.Mat()
    try {
        cv.cvtColor(rgba, gray, cv.COLOR_RGBA2GRAY)
        cv.Sobel(gray, gx, cv.CV_32F, 1, 0, 3)
        cv.Sobel(gray, gy, cv.CV_32F, 0, 1, 3)
        cv.magnitude(gx, gy, mag)
        return mag
    } finally {
        rgba.delete()
        gray.delete()
        gx.delete()
        gy.delete()
    }
}

/**
 * Detect a draggable floating fox overlay stuck along the left screen edge (e.g. covering Kho grid cell 0)
 * using Sobel edge matching (robust against semi-transparent background tint) and drag it to top-center sky.
 */
const findFloatingOverlayLeft = async (screenshotBuf, geometry = null, threshold = 0.58) => {
    if (!screenshotBuf || !fs.existsSync(FOX_OVERLAY_PATH)) return null
    const img = Buffer.isBuffer(screenshotBuf) ? await Jimp.read(screenshotBuf) : screenshotBuf
    const g = geometry || createGeometry(img.bitmap.width, img.bitmap.height)
    const searchW = Math.max(80, Math.round(img.bitmap.width * 0.24))
    const searchH = Math.max(120, Math.round(img.bitmap.height * 0.62))
    const roi = img.clone().crop(0, 0, Math.min(img.bitmap.width, searchW), Math.min(img.bitmap.height, searchH))
    const tplRaw = await Jimp.read(FOX_OVERLAY_PATH)

    let srcEdge = null
    let best = { score: 0, x: 0, y: 0, scale: 1 }
    try {
        srcEdge = _toSobelEdgeMat(roi)
        const baseScale = g.renderScale || 1
        const scales = [0.85, 0.95, 1.0, 1.1, 1.25].map((v) => v * baseScale)
        for (const s of scales) {
            const tw = Math.max(20, Math.round(tplRaw.bitmap.width * s))
            const th = Math.max(20, Math.round(tplRaw.bitmap.height * s))
            if (tw > srcEdge.cols || th > srcEdge.rows) continue
            const scaled = Math.abs(s - 1) <= 0.02 ? tplRaw : tplRaw.clone().resize(tw, th)
            const tEdge = _toSobelEdgeMat(scaled)
            const res = new cv.Mat()
            try {
                cv.matchTemplate(srcEdge, tEdge, res, cv.TM_CCOEFF_NORMED)
                const mm = cv.minMaxLoc(res)
                if (mm.maxVal > best.score) {
                    best = {
                        score: mm.maxVal,
                        x: mm.maxLoc.x + Math.round(tw / 2),
                        y: mm.maxLoc.y + Math.round(th / 2),
                        scale: Number(s.toFixed(2)),
                    }
                }
            } finally {
                tEdge.delete()
                res.delete()
            }
        }
    } finally {
        srcEdge && srcEdge.delete()
    }

    // Only treat as obstructing when below the top safe bar (y > 10% height)
    if (best.score >= threshold && best.y > img.bitmap.height * 0.10) {
        return best
    }
    return null
}

const parkFloatingOverlay = async (driver) => {
    try {
        if (!fs.existsSync(FOX_OVERLAY_PATH)) return false
        const buf = await _captureScreenshotBuffer(driver)
        if (!buf) return false
        const g = _getGeometry(driver)
        const hit = await findFloatingOverlayLeft(buf, g)
        if (!hit) return false
        const destX = Math.round(g.rawWidth * 0.5)
        const destY = Math.round(g.rawHeight * 0.06)
        driver.appendLog?.(`[UI] Phát hiện icon nổi che góc trái (${hit.x}, ${hit.y}, score=${hit.score.toFixed(2)}) -> kéo lên (${destX}, ${destY}).`)
        await _actionPx(driver, [
            { duration: 0, x: hit.x, y: hit.y },
            { duration: 500, x: destX, y: destY },
        ])
        await driver.sleep(0.4, { compensate: false })
        driver._foxParked = true
        return true
    } catch (_) {
        return false
    }
}

const runSupplierDutyLoop = async (driver, gameOptions = {}) => {
    const supId = driver.deviceId || 'unknown'
    const pollMs = Math.max(300, Math.min(5000, Number(P('trade.supplierLoopPollMs')) || 1000))
    const maxPages = Math.max(1, Math.min(8, Number(P('trade.supplierMaxStallPages')) || 3))
    const timeoutMs = (Number(P('trade.waitTimeoutSec')) || 90) * 1000
    const anchors = _getAnchors(driver)

    tradeCoordinator.registerSupplier(supId, {
        role: 'supplier',
        friendTab: gameOptions.friendTab || 'friends',
        friendSlot: Number(gameOptions.friendSlot) || 1,
    })
    driver.setStep?.('[Acc cung cấp] Đang trực tầng trệt chờ cấp đồ...')
    driver.appendLog?.(`[Acc cung cấp] Đã sẵn sàng trực cấp đồ (deviceId=${supId}, isAds=false, maxPrice=false).`)

    try {
        while (!(driver.isStopped && driver.isStopped())) {
            if (typeof driver.waitIfPaused === 'function') await driver.waitIfPaused()
            const req = await tradeCoordinator.waitNextRequest(supId, pollMs, () => Boolean(driver.isStopped && driver.isStopped()))
            if (!req) continue

            driver.setStep?.(`[Acc cung cấp] Đang chuẩn bị đồ cho ${req.mainId} (${req.source})...`)
            const listedSlots = []
            const outOfStock = []
            let stallFull = false

            await backToGame(driver)
            await goDownLast(driver)
            await driver.sleep(0.4, { compensate: false })
            await _tapAnchor(driver, anchors.sellStallOpenButton)
            await driver.sleep(P('sell.openShopDelay'), { compensate: false })
            await _scrollShopToStart(driver)

            let currentPage = 0
            const findAndFreeSlot = async () => {
                while (currentPage < maxPages) {
                    const sold = await driver.getCoordinateItemOnScreen(_getItemPath(ItemKeys.soldSlot), SlotPositions.quayhang)
                    if (sold) {
                        await _tapCoord(driver, sold)
                        await driver.sleep(0.1, { compensate: false })
                        await _tapCoord(driver, sold)
                        await driver.sleep(P('sell.collectMoneyDelay'), { compensate: false })
                    }
                    const empty = await driver.getCoordinateItemOnScreen(_getItemPath(ItemKeys.emptySellSlot), SlotPositions.quayhang)
                    if (empty) {
                        return { coord: empty, pageIndex: currentPage, slotIndex: _findNearestStallSlotIndex(driver, empty) }
                    }
                    if (currentPage < maxPages - 1) {
                        await _swipeStallPage(driver, 'left')
                        currentPage++
                    } else {
                        break
                    }
                }
                return null
            }

            for (const item of req.items) {
                if (driver.isStopped && driver.isStopped()) break
                const tplPath = getBandoTemplatePath(item.itemKey)
                if (!tplPath) {
                    outOfStock.push({ itemKey: item.itemKey, reason: 'missing_bando_template' })
                    continue
                }
                const stacks = Array.isArray(item.stacks) ? item.stacks : [Math.min(10, item.totalMissing || 1)]
                for (const qty of stacks) {
                    if (driver.isStopped && driver.isStopped()) break
                    const slot = await findAndFreeSlot()
                    if (!slot) {
                        stallFull = true
                        outOfStock.push({ itemKey: item.itemKey, qty, reason: 'stall_full' })
                        break
                    }
                    await _tapCoord(driver, slot.coord)
                    await driver.sleep(P('sell.emptySlotDelay'), { compensate: false })
                    const optIdx = Number.isFinite(Number(item.option)) ? Number(item.option) : SellItemOptions.goods
                    await _tapAnchor(driver, anchors.sellOptions[optIdx] || anchors.sellOptions[SellItemOptions.goods])
                    await driver.sleep(P('sell.selectSlotDelay'), { compensate: false })
                    if (!driver._foxParked) {
                        await parkFloatingOverlay(driver)
                    }

                    const bandoRate = tplPath.includes('icons_bando')
                        ? Math.min(Number(P('image.defaultMatchRate')) || 0.85, 0.70)
                        : null
                    const picked = await driver.tapItemOnScreen(tplPath, SlotPositions.bando, bandoRate)
                    if (!picked) {
                        await driver.press(KeyCode.BACK)
                        await driver.sleep(0.3, { compensate: false })
                        outOfStock.push({ itemKey: item.itemKey, qty, reason: 'not_in_stock' })
                        break
                    }

                    // Always disable ads and force regular price (never maxSellPrice) when supplying main account
                    await _sell(driver, false, { targetQty: qty, maxPrice: false, explicitMaxPrice: true })
                    if (optIdx === SellItemOptions.other) {
                        await driver.sleep(0.3, { compensate: false })
                        await _tapAnchor(driver, anchors.sellOtherConfirmButton)
                    }
                    listedSlots.push({
                        pageIndex: slot.pageIndex,
                        slotIndex: slot.slotIndex,
                        itemKey: item.itemKey,
                        qty,
                    })
                    driver.appendLog?.(`[Acc cung cấp] Đã treo ${item.itemKey} x${qty} tại trang ${slot.pageIndex + 1} ô #${slot.slotIndex + 1} (tắt QC)`)
                }
                if (stallFull) break
            }

            await backToGame(driver)
            const report = tradeCoordinator.reportSupplierReady(req.id, { listedSlots, outOfStock, stallFull })
            if (report && report.state === TradeState.READY) {
                driver.setStep?.(`[Acc cung cấp] Đã treo ${listedSlots.length} ô, chờ ${req.mainId} mua...`)
                await tradeCoordinator.waitMainDone(req.id, timeoutMs, () => Boolean(driver.isStopped && driver.isStopped()))
                driver.appendLog?.(`[Acc cung cấp] Hoàn tất giao dịch ${req.id}.`)
            }
            driver.setStep?.('[Acc cung cấp] Đang trực tầng trệt chờ cấp đồ...')
        }
    } finally {
        tradeCoordinator.unregisterDevice(supId)
    }
}

const vongQuayHeFree = async (driver, skipPrepare = false) => {
    console.log(`[Vòng quay hề] Bắt đầu kiểm tra vòng quay chú hề free...`)
    driver.setStep?.('Đang quay vòng quay chú hề')
    if (!skipPrepare) {
        await backToGame(driver)
        await goDownLast(driver)
        await driver.sleep(0.5, { compensate: false })
    }

    const iconFree = await driver.getCoordinateItemOnScreen(_getItemPath(ItemKeys.vongQuayHeFree), SlotPositions.chuhefree)
    if (iconFree) {
        const g = _getGeometry(driver)
        const freePx = _coordToPx(driver, iconFree)
        const wheelOffsetPx = Math.round(42 * g.renderScale)
        await _tapPx(driver, freePx.x, Math.min(g.rawHeight - 1, freePx.y + wheelOffsetPx))
        await driver.sleep(1.5, { compensate: false })

        const btnQuay = await driver.getCoordinateItemOnScreen(_getItemPath(ItemKeys.vongQuayHeQuay), SlotPositions.chuhequay)
        if (btnQuay) {
            await _tapCoord(driver, btnQuay)
            await driver.sleep(P('game.clownSpinWait'), { compensate: false })
            await _tapCoord(driver, btnQuay)
        } else {
            console.log(`[Vòng quay hề] Không thấy nút quay (vong-quay-he-quay).`)
        }
        await backToGame(driver)
    } else {
        console.log(`[Vòng quay hề] Không thấy nút quay miễn phí (vong-quay-he-free).`)
    }
}

module.exports = {
    openGame,
    openChests,
    goDown,
    goUp,
    goDownLast,
    backToGame,
    harvestTrees,
    plantTrees,
    makeItems,
    sellItems,
    findTreeOnScreen,
    sellEventItems,
    buy8SlotItem,
    goFriendHouse,
    goMyHouse,
    makeEvents,
    haveshoponscreen,
    findbugonfloor,
    readNumbersAndSave,
    ensurePythonServer,
    shutdownPythonServer,
    giaoHangCu,
    vongQuayHeFree,
    xeBo,
    khinhKhiCau,
    goFriendHouseByConfig,
    fulfillShortageViaSupplier,
    runSupplierDutyLoop,
}

// ===== Private helpers =====

const _sleepInterruptible = async (driver, seconds) => {
    let remaining = Math.max(0, Number(seconds) || 0)
    while (remaining > 0) {
        if (driver.isStopped && driver.isStopped()) return false
        const chunk = Math.min(1, remaining)
        await driver.sleep(chunk, { compensate: false })
        remaining -= chunk
    }
    return !(driver.isStopped && driver.isStopped())
}

const _scrollShopToStart = async (driver) => {
    const configuredBetween = Number(P('scroll.delayBetweenSwipe'))
    const betweenDelay = configuredBetween > 0 ? Math.max(0.2, configuredBetween) : 0
    const g = _getGeometry(driver)
    const anchors = _getAnchors(driver)
    const sStart = g.resolvePointToScreen(anchors.sellShelfSwipeRightStart)
    const sEnd = g.resolvePointToScreen(anchors.sellShelfSwipeRightEnd)
    await _actionPx(driver, [
        { duration: 0, x: sStart.x, y: sStart.y },
        { duration: P('sell.scrollShopDuration'), x: sEnd.x, y: sEnd.y },
    ])
    await driver.sleep(betweenDelay, { compensate: false })
    await _actionPx(driver, [
        { duration: 0, x: sStart.x, y: sStart.y },
        { duration: P('sell.scrollShopDuration'), x: sEnd.x, y: sEnd.y },
    ])
    await driver.sleep(P('sell.afterScrollToStartDelay'), { compensate: false })
}

const _reopenShop = async (driver, shopAnchor = null, scrollStart = true) => {
    const targetShop = shopAnchor || _getAnchors(driver).sellStallOpenButton
    await backToGame(driver)
    if (!(await _sleepInterruptible(driver, 1.5))) return false
    await _tapAnchor(driver, targetShop)
    await driver.sleep(P('sell.openShopDelay'), { compensate: false })
    if (scrollStart) {
        await _scrollShopToStart(driver)
    }
    return !(driver.isStopped && driver.isStopped())
}

const _recoverStaleShop = async (driver, stallState, { shopAnchor = null, scrollStart = true } = {}) => {
    if (driver.isStopped && driver.isStopped()) return 'stopped'
    const targetShop = shopAnchor || _getAnchors(driver).sellStallOpenButton

    const staleRestartMinutes = Number(P('sell.staleRestartMinutes')) || 0
    const maxStaleRestarts = Number(P('sell.maxStaleRestarts')) || 0
    const softRefreshCycles = Number(P('sell.softRefreshCycles')) || 0
    const idleWait = Number(P('sell.idleWaitWhenFull')) || 0

    if (staleRestartMinutes > 0 && Date.now() - stallState.lastSaleTime >= staleRestartMinutes * 60 * 1000) {
        if (maxStaleRestarts > 0 && stallState.staleRestarts >= maxStaleRestarts) {
            console.log(`[Bán hàng] Đã đạt giới hạn ${maxStaleRestarts} lần khởi động lại khi kẹt bán, thoát vòng bán.`)
            sendAlert('sellStalled', {
                deviceId: driver.deviceId,
                title: 'Kẹt bán hàng vượt giới hạn restart',
                message: `Quầy bán bị kẹt quá ${staleRestartMinutes} phút và đã đạt giới hạn ${maxStaleRestarts} lần khởi động lại.`,
            }).catch(() => {})
            return 'max_restarts'
        }
        stallState.staleRestarts++
        stats.recordRestart('game')
        driver.setStep?.(`Bán hàng: khởi động lại game (lần ${stallState.staleRestarts})`)
        console.log(`[Bán hàng] Quá ${staleRestartMinutes} phút không bán được món nào → thoát game vào lại (lần ${stallState.staleRestarts}) và tiếp tục bán...`)
        sendAlert('sellStalled', {
            deviceId: driver.deviceId,
            title: 'Kẹt bán hàng ban đêm',
            message: `Quá ${staleRestartMinutes} phút không bán được thêm món nào → khởi động lại game lần ${stallState.staleRestarts}.`,
        }).catch(() => {})
        await (module.exports.openGame || openGame)(driver)
        if (driver.isStopped && driver.isStopped()) return 'stopped'
        await goDownLast(driver)
        if (driver.isStopped && driver.isStopped()) return 'stopped'
        await driver.sleep(0.5, { compensate: false })
        await _tapAnchor(driver, targetShop)
        await driver.sleep(P('sell.openShopDelay'), { compensate: false })
        if (scrollStart) {
            await _scrollShopToStart(driver)
        }
        stallState.lastSaleTime = Date.now()
        stallState.emptyCycles = 0
        return 'restarted'
    }

    if (softRefreshCycles > 0 && stallState.emptyCycles >= softRefreshCycles) {
        driver.setStep?.('Bán hàng: làm mới quầy')
        console.log(`[Bán hàng] Quầy không đổi sau ${stallState.emptyCycles} chu kỳ trống → đóng và mở lại quầy để đồng bộ...`)
        const ok = await _reopenShop(driver, targetShop, scrollStart)
        if (!ok) return 'stopped'
        stallState.emptyCycles = 0
        return 'refreshed'
    }

    driver.setStep?.('Bán hàng: quầy đầy, đang chờ bán...')
    if (idleWait > 0) {
        const ok = await _sleepInterruptible(driver, idleWait)
        if (!ok) return 'stopped'
    }
    return 'waited'
}

const _getItemPath = (itemId) => {
    if (!itemId) return null
    return resolve(__dirname, `./item/${itemId}.png`)
}

const _getItemId = (items) => {
    if (typeof items === 'object') {
        const foundIndex = items.findIndex((element) => element.value > 0)
        if (foundIndex >= 0) {
            items[foundIndex].value--
            return items[foundIndex].key
        }
        return null
    }
    return null
}

const _sell = async (driver, isAds = true, maxPriceOrOpts = false) => {
    const anchors = _getAnchors(driver)
    const opts = typeof maxPriceOrOpts === 'object' && maxPriceOrOpts !== null
        ? maxPriceOrOpts
        : { maxPrice: Boolean(maxPriceOrOpts), targetQty: 10, explicitMaxPrice: false }
    const targetQty = Math.max(1, Math.min(10, Math.round(Number(opts.targetQty ?? 10) || 10)))
    const qtyTaps = targetQty === 10 ? 10 : Math.max(0, targetQty - 1)

    await driver.sleep(0.3, { compensate: false })
    if (targetQty < 10) {
        // KVTM defaults stall qty to min(10, stock/half-stack), NOT 1 -> reset down to 1 first, then increment to targetQty
        for (let i = 0; i < 10; i++) {
            await _tapAnchor(driver, anchors.sellQuantityMinusButton)
            await driver.sleep(DelayTime, { compensate: false })
        }
        await driver.sleep(0.3, { compensate: false })
    }
    for (let i = 0; i < qtyTaps; i++) {
        await _tapAnchor(driver, anchors.sellQuantityPlusButton)
        await driver.sleep(DelayTime, { compensate: false })
    }
    await driver.sleep(0.3, { compensate: false })
    const shouldMaxPrice = opts.explicitMaxPrice
        ? Boolean(opts.maxPrice)
        : Boolean(opts.maxPrice || driver?.maxSellPrice)
    if (shouldMaxPrice) {
        const holdMs = Math.max(200, Math.round(Number(P('sell.maxPriceHoldMs')) || 3000))
        await _longPressAnchor(driver, anchors.sellPricePlusButton, holdMs)
        await driver.sleep(0.3, { compensate: false })
    }
    if (!isAds) {
        await _tapAnchor(driver, anchors.sellAdsCheckbox)
        await driver.sleep(0.3, { compensate: false })
        await _tapAnchor(driver, anchors.sellConfirmButton)
        await driver.sleep(0.8, { compensate: false })
    } else {
        await _tapAnchor(driver, anchors.sellConfirmButton)
        await driver.sleep(0.8, { compensate: false })
    }
}

module.exports._sell = _sell
module.exports._findMakeRecipeSlot = _findMakeRecipeSlot
module.exports._getMakeRecipeIconPath = _getMakeRecipeIconPath
module.exports.findFloatingOverlayLeft = findFloatingOverlayLeft
module.exports.parkFloatingOverlay = parkFloatingOverlay
module.exports.findGreenPackConfirmButton = findGreenPackConfirmButton
module.exports.findGemSkipButton = findGemSkipButton
