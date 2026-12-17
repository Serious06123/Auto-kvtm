const { KeyCode, SwipeDirection } = require('../../engine/webdriverio')
const { sanitizeDeviceId } = require('../../engine/adb')
const { detectBugInROIs } = require('../../engine/image')
const { createGeometry, createFloorEngine } = require('../../engine/geometry')
const { ROI_ANCHORS, UI_ANCHORS } = require('./anchors')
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

    // Step 1: Handle Launcher (supports both new Launcher UI and legacy ZingPlay Launcher)
    let gamePosition = await driver.getCoordinateItemOnScreen(_getItemPath(ItemKeys.game1), null)
    let count = 0
    if (!gamePosition) {
        while (count < P('game.loginRetry')) {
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
            await driver.sleep(1, { compensate: false })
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

    for (let i = 0; i < P('game.backPressCount'); i++) {
        if (driver.isStopped && driver.isStopped()) return
        await driver.press(KeyCode.BACK)
        await driver.sleep(0.6, { compensate: false })
    }
    await _tapAnchor(driver, UI_ANCHORS.quitStayButton)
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
}

const openChests = async (driver, skipPrepare = false) => {
    driver.setStep?.('Đang mở rương')
    if (!skipPrepare) {
        await goDownLast(driver)
    }
    const g = _getGeometry(driver)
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
        await _tapAnchor(driver, UI_ANCHORS.chestTapSecondary)
        await driver.sleep(0.2, { compensate: false })
        await _tapAnchor(driver, UI_ANCHORS.chestTapSecondary)
        await driver.sleep(0.5, { compensate: false })
        for (let i = 0; i < 10; i++) {
            await _tapAnchor(driver, UI_ANCHORS.chestCollectTap)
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
            await _tapAnchor(driver, UI_ANCHORS.chestAltSecondary)
            await driver.sleep(0.2, { compensate: false })
            await _tapAnchor(driver, UI_ANCHORS.chestAltSecondary)
            await driver.sleep(0.5, { compensate: false })
            for (let i = 0; i < 10; i++) {
                await _tapAnchor(driver, UI_ANCHORS.chestCollectTap)
                await driver.sleep(0.2, { compensate: false })
            }
            await backToGame(driver)
        }
    }
    await backToGame(driver)
}

const backToGame = async (driver) => {
    for (let i = 0; i < P('game.backToGamePresses'); i++) {
        await driver.press(KeyCode.BACK)
        await driver.sleep(P('game.backToGameDelay'), { compensate: false })
    }
    await _tapAnchor(driver, UI_ANCHORS.quitStayButton)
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
        await _tapAnchor(driver, UI_ANCHORS.groundReturnButton)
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
    const openerPot = row0.potCenters[0]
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
        await _tapAnchor(driver, UI_ANCHORS.trayDismissSafeTap)
        await driver.sleep(P('bug.closePanelDelay'), { compensate: false })
        checkedPots.add(`${absoluteFloorIndex}_${potIndex}`)
        return true
    } else {
        console.log(`Chậu thứ ${potIndex + 1} không có vợt xanh, đóng bảng chọn.`)
        checkedPots.add(potId)
        await driver.sleep(P('bug.closePanelDelay'), { compensate: false })
        await _tapAnchor(driver, UI_ANCHORS.trayDismissSafeTap)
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

    const batchSize = _getVisibleFloors(driver) // 2 cho 16:9 & 4:3, 4 cho 1:1
    const bugStepDesignPx = Number(P('bug.floorStepDesignPx')) || 282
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
            const rowROIs = floorEngine.resolveBugROIsForRow(floorOffset, actualFloorIndex, bugStepDesignPx)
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
    let slotItem = await driver.getCoordinateItemOnScreen(_getItemPath(treeKey), SlotPositions.caytrong)
    let retryCount = 0
    while (!slotItem && retryCount++ < 5) {
        await _tapAnchor(driver, isFindNext ? UI_ANCHORS.seedNextArrow : UI_ANCHORS.seedPrevArrow)
        await driver.sleep(0.2, { compensate: false })
        slotItem = await driver.getCoordinateItemOnScreen(_getItemPath(treeKey), SlotPositions.caytrong)
    }
    return slotItem
}

const _plantVisibleChunk = async (driver, mutex, treeKey, chunkFloors, lastFloorPot, isFindNext = true, skipBackToGame = false) => {
    if (mutex.value >= 1) return
    const floorEngine = _getFloorEngine(driver)
    const openerPot = floorEngine.resolveRow(0).potCenters[0]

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

const makeItems = async (driver, floor = 1, slot = 0, number = 1, mutex) => {
    if (mutex.value >= 1) return
    driver.setStep?.(`Đang sản xuất (tầng ${floor})`)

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
    const safeSlot = Math.max(0, Math.round(Number(slot) || 0))
    const pageIndex = Math.floor(safeSlot / UI_ANCHORS.makeSlotList.length)
    const localSlotIndex = safeSlot % UI_ANCHORS.makeSlotList.length

    for (let p = 0; p < pageIndex; p++) {
        await _tapAnchor(driver, UI_ANCHORS.makeNextArrow)
        await driver.sleep(0.25, { compensate: false })
    }

    const recipePt = g.resolvePointToScreen(UI_ANCHORS.makeSlotList[localSlotIndex])
    const dropPt = g.resolvePointToScreen(UI_ANCHORS.defaultProductDrop)

    for (let i = 0; i < number; i++) {
        await _actionPx(driver, [
            { duration: 0, x: recipePt.x, y: recipePt.y },
            { duration: P('make.dragDuration'), x: dropPt.x, y: dropPt.y },
        ])
        await driver.sleep(P('make.delayPerItem'), { compensate: false })
    }
    await driver.sleep(P('make.afterMakeDelay'), { compensate: false })

    // Mở thông tin máy & bấm nút sửa độ bền máy (đa độ phân giải), sau đó đóng panel quay lại game
    await _tapPx(driver, machineInfoPt.x, machineInfoPt.y)
    await driver.sleep(P('make.closePanelDelay'), { compensate: false })
    await _tapAnchor(driver, UI_ANCHORS.makeRepairConfirmButton)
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

const _sellSelectedItem = async (driver, option, items, itemId, isAds, mutex2, maxPrice = false) => {
    while (itemId) {
        if (await driver.tapItemOnScreen(_getItemPath(itemId), SlotPositions.bando)) {
            driver.appendLog?.(`[Bán hàng] Bán ${itemId}${_formatTappedCoord(driver)}`)
            await _sell(driver, isAds, maxPrice)
            const currentOption = _getItemOption(items, itemId, option)
            if (currentOption == SellItemOptions.other) {
                await driver.sleep(0.3, { compensate: false })
                await _tapAnchor(driver, UI_ANCHORS.sellOtherConfirmButton)
            }
            mutex2.value++
            return _getItemId(items)
        } else {
            if (Array.isArray(items)) {
                const idx = items.findIndex((el) => el.key === itemId)
                if (idx >= 0) items[idx].value = 0
            }
            itemId = _getItemId(items)
        }
    }
    return null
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
    await _tapAnchor(driver, UI_ANCHORS.sellStallOpenButton)
    await driver.sleep(P('sell.openShopDelay'), { compensate: false })

    await _scrollShopToStart(driver)
    let itemId = _getItemId(items)
    let count = 0
    let cnt = mutex2.value
    let activeOption = null
    const stallState = {
        lastSaleTime: Date.now(),
        emptyCycles: 0,
        staleRestarts: 0,
    }
    while (itemId) {
        if (driver.isStopped && driver.isStopped()) break
        const soldSlot = await driver.getCoordinateItemOnScreen(_getItemPath(ItemKeys.soldSlot), SlotPositions.quayhang)
        if (soldSlot !== null) {
            await _tapCoord(driver, soldSlot)
            await driver.sleep(0.1, { compensate: false })
            await _tapCoord(driver, soldSlot)
            await driver.sleep(P('sell.collectMoneyDelay'), { compensate: false })
            const currentOption = _getItemOption(items, itemId, option)
            if (activeOption !== currentOption) {
                await _tapAnchor(driver, UI_ANCHORS.sellOptions[currentOption] || UI_ANCHORS.sellOptions[0])
                await driver.sleep(P('sell.selectSlotDelay'), { compensate: false })
                activeOption = currentOption
            }
            const beforeSold = mutex2.value
            itemId = await _sellSelectedItem(driver, option, items, itemId, isAds, mutex2, maxPrice)
            if (mutex2.value > beforeSold) {
                stallState.lastSaleTime = Date.now()
                stallState.emptyCycles = 0
            }
            if (!itemId) break
            continue
        }

        const emptySlot = await driver.getCoordinateItemOnScreen(_getItemPath(ItemKeys.emptySellSlot), SlotPositions.quayhang)
        if (emptySlot != null) {
            await _tapCoord(driver, emptySlot)
            await driver.sleep(P('sell.emptySlotDelay'), { compensate: false })
            const currentOption = _getItemOption(items, itemId, option)
            if (activeOption !== currentOption) {
                await _tapAnchor(driver, UI_ANCHORS.sellOptions[currentOption] || UI_ANCHORS.sellOptions[0])
                await driver.sleep(P('sell.selectSlotDelay'), { compensate: false })
                activeOption = currentOption
            }
            const beforeSold = mutex2.value
            itemId = await _sellSelectedItem(driver, option, items, itemId, isAds, mutex2, maxPrice)
            if (mutex2.value > beforeSold) {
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
                    await _tapAnchor(driver, UI_ANCHORS.sellAdsBoostConfirmButton)
                    await driver.sleep(0.5, { compensate: false })
                    await _tapAnchor(driver, UI_ANCHORS.sellAdsBoostCloseButton)
                }
                cnt--
            }
        }
        await driver.sleep(0.2, { compensate: false })
        if (count < 2) {
            const g = _getGeometry(driver)
            const sStart = g.resolvePointToScreen(UI_ANCHORS.sellShelfSwipeLeftStart)
            const sEnd = g.resolvePointToScreen(UI_ANCHORS.sellShelfSwipeLeftEnd)
            await _actionPx(driver, [
                { duration: 0, x: sStart.x, y: sStart.y },
                { duration: P('sell.scrollBackDuration'), x: sEnd.x, y: sEnd.y },
            ])
        }

        await driver.sleep(P('sell.afterScrollDelay'), { compensate: false })

        count++
        if (count > 2) {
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
                            await driver.sleep(0.1, { compensate: false })
                            await _tapCoord(driver, soldSlot2)
                            await driver.sleep(P('sell.collectMoneyDelay'), { compensate: false })
                            const currentOption = _getItemOption(items, itemId, option)
                            if (activeOption !== currentOption) {
                                await _tapAnchor(driver, UI_ANCHORS.sellOptions[currentOption] || UI_ANCHORS.sellOptions[0])
                                await driver.sleep(P('sell.selectSlotDelay'), { compensate: false })
                                activeOption = currentOption
                            }
                            itemId = await _sellSelectedItem(driver, option, items, itemId, isAds, mutex2, maxPrice)
                            if (!itemId) break
                            continue
                        }

                        const emptySlot2 = await driver.getCoordinateItemOnScreen(_getItemPath(ItemKeys.emptySellSlot), SlotPositions.quayhang)
                        if (emptySlot2 != null) {
                            await _tapCoord(driver, emptySlot2)
                            await driver.sleep(P('sell.emptySlotDelay'), { compensate: false })
                            const currentOption = _getItemOption(items, itemId, option)
                            if (activeOption !== currentOption) {
                                await _tapAnchor(driver, UI_ANCHORS.sellOptions[currentOption] || UI_ANCHORS.sellOptions[0])
                                await driver.sleep(P('sell.selectSlotDelay'), { compensate: false })
                                activeOption = currentOption
                            }
                            itemId = await _sellSelectedItem(driver, option, items, itemId, isAds, mutex2, maxPrice)
                            if (!itemId) break
                            continue
                        }
                        continue
                    } else {
                        if (await driver.haveItemOnScreen(_getItemPath(ItemKeys.chuachon), SlotPositions.p2)) {
                            await driver.press(KeyCode.BACK)
                        } else {
                            await backToGame(driver)
                            await _tapAnchor(driver, UI_ANCHORS.sellStallOpenButton)
                            await driver.sleep(P('sell.openShopDelay'), { compensate: false })
                        }
                        break
                    }
                }
            } else if (!loop) {
                stallState.emptyCycles++
                const recovery = await _recoverStaleShop(driver, stallState, {
                    shopAnchor: UI_ANCHORS.sellStallOpenButton,
                    scrollStart: true,
                })
                if (recovery === 'stopped' || recovery === 'max_restarts') {
                    break
                }
                if (recovery === 'refreshed' || recovery === 'restarted') {
                    activeOption = null
                    count = 0
                    cnt = mutex2.value
                    continue
                }
                await _scrollShopToStart(driver)
                count = 0
                cnt = mutex2.value
                continue
            }
            if (mutex.value == 1 && _retryDepth < 3 && !(driver.isStopped && driver.isStopped())) {
                return await sellItems(driver, option, items, mutex, mutex2, removeItems, isAds, loop, skipPrepareOrOpts, _retryDepth + 1)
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
    const eventTabAnchor = UI_ANCHORS.sellOptions[SellItemOptions.events]

    await _tapAnchor(driver, UI_ANCHORS.sellStallOpenButton)
    await driver.sleep(P('sell.openShopDelay'), { compensate: false })

    let count = 0
    let cnt = 0
    const stallState = {
        lastSaleTime: Date.now(),
        emptyCycles: 0,
        staleRestarts: 0,
    }
    while (cnt < quantity) {
        if (driver.isStopped && driver.isStopped()) break
        const soldSlot = await driver.getCoordinateItemOnScreen(_getItemPath(ItemKeys.soldSlot), SlotPositions.quayhang)
        if (soldSlot !== null) {
            await _tapCoord(driver, soldSlot)
            await driver.sleep(0.1, { compensate: false })
            await _tapCoord(driver, soldSlot)
            await driver.sleep(P('sell.collectMoneyDelay'), { compensate: false })
            await _tapAnchor(driver, eventTabAnchor)
            await driver.sleep(P('sell.selectSlotDelay'), { compensate: false })
            const eventItemSlot = await driver.tapItemOnScreen(_getItemPath(itemKey), SlotPositions.bando)
            if (eventItemSlot) {
                driver.appendLog?.(`[Bán sự kiện] Bán ${itemKey}${_formatTappedCoord(driver)}`)
                await _sell(driver, isAds, maxPrice)
                cnt++
                stallState.lastSaleTime = Date.now()
                stallState.emptyCycles = 0
                continue
            } else {
                await driver.press(KeyCode.BACK)
                continue
            }
        }
        const emptySlot = await driver.getCoordinateItemOnScreen(_getItemPath(ItemKeys.emptySellSlot), SlotPositions.quayhang)
        if (emptySlot != null) {
            await _tapCoord(driver, emptySlot)
            await driver.sleep(P('sell.selectSlotDelay'), { compensate: false })
            await _tapAnchor(driver, eventTabAnchor)
            await driver.sleep(P('sell.selectSlotDelay'), { compensate: false })
            const eventItemSlot1 = await driver.tapItemOnScreen(_getItemPath(itemKey), SlotPositions.bando)
            if (eventItemSlot1) {
                driver.appendLog?.(`[Bán sự kiện] Bán ${itemKey}${_formatTappedCoord(driver)}`)
                await _sell(driver, isAds, maxPrice)
                cnt++
                stallState.lastSaleTime = Date.now()
                stallState.emptyCycles = 0
                continue
            } else {
                await driver.press(KeyCode.BACK)
                continue
            }
        }
        if (isAds && count == 0) {
            const chuaqc = await driver.getCoordinateItemOnScreen(_getItemPath(ItemKeys.chuaqc), SlotPositions.quayhang)
            if (chuaqc) {
                await _tapCoord(driver, chuaqc)
                await driver.sleep(0.5, { compensate: false })
                await _tapAnchor(driver, UI_ANCHORS.sellAdsBoostConfirmButton)
                await driver.sleep(0.5, { compensate: false })
                await _tapAnchor(driver, UI_ANCHORS.sellAdsBoostCloseButton)
            }
        }
        await driver.sleep(0.2, { compensate: false })
        if (count < 2) {
            const g = _getGeometry(driver)
            const sStart = g.resolvePointToScreen(UI_ANCHORS.sellShelfSwipeLeftStart)
            const sEnd = g.resolvePointToScreen(UI_ANCHORS.sellShelfSwipeLeftEnd)
            await _actionPx(driver, [
                { duration: 0, x: sStart.x, y: sStart.y },
                { duration: P('sell.eventScrollDuration'), x: sEnd.x, y: sEnd.y },
            ])
        }
        await driver.sleep(P('sell.afterScrollDelay'), { compensate: false })
        count++
        if (count > 2) {
            stallState.emptyCycles++
            const recovery = await _recoverStaleShop(driver, stallState, {
                shopAnchor: UI_ANCHORS.sellStallOpenButton,
                scrollStart: false,
            })
            if (recovery === 'stopped' || recovery === 'max_restarts') {
                break
            }
            if (recovery === 'waited') {
                const ok = await _reopenShop(driver, UI_ANCHORS.sellStallOpenButton, false)
                if (!ok) break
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
    await _tapAnchor(driver, UI_ANCHORS.sellStallOpenButton)
    await driver.sleep(0.3, { compensate: false })

    let count = 2
    while (count-- > 0) {
        for (let i = 0; i < UI_ANCHORS.sellSlotList.length; i++) {
            await _tapAnchor(driver, UI_ANCHORS.sellSlotList[i])
        }
    }
    await _tapAnchor(driver, UI_ANCHORS.groundReturnButton)
    await driver.sleep(0.7, { compensate: false })
}

const goFriendHouse = async (driver, index) => {
    const idx = Math.max(0, Math.min(UI_ANCHORS.friendHouseList.length - 1, Number(index) || 0))
    await driver.tapItemOnScreen(_getItemPath(ItemKeys.friendHouse), SlotPositions.p3p4)
    await driver.sleep(0.5, { compensate: false })
    await _tapAnchor(driver, UI_ANCHORS.friendHouseList[idx])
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
        const swipeStart = g.resolvePointToScreen(UI_ANCHORS.makeEventsSwipeStart)
        const swipeEnd = g.resolvePointToScreen(UI_ANCHORS.makeEventsSwipeEnd)
        const dragStart = g.resolvePointToScreen(UI_ANCHORS.makeEventsDragStart)
        const dragEnd = g.resolvePointToScreen(UI_ANCHORS.makeEventsDragEnd)

        for (let i = 0; i < 5; i++) {
            await _tapAnchor(driver, UI_ANCHORS.makeEventsBottomTap)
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
            await _tapAnchor(driver, UI_ANCHORS.makeEventsItemTap)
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
        if (!panelAlreadyOpen) {
            await _tapAnchor(driver, UI_ANCHORS.warehouseOpenButton)
            await driver.sleep(0.5, { compensate: false })
        }
        if (type == 1) {
            await _tapAnchor(driver, UI_ANCHORS.warehouseTab1)
            await driver.sleep(1, { compensate: false })
        }
        if (type == 2) {
            await _tapAnchor(driver, UI_ANCHORS.warehouseTab2)
            await driver.sleep(1, { compensate: false })
        }
        const screenshotDataRaw = await driver.screenshot()
        const screenshotBase64 = typeof screenshotDataRaw === 'string'
            ? screenshotDataRaw
            : Buffer.isBuffer(screenshotDataRaw)
                ? screenshotDataRaw.toString('base64')
                : screenshotDataRaw.value || ''

        const g = _getGeometry(driver)
        const ocrRect = g.resolveRegionToScreen(ROI_ANCHORS.readkho)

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

    await _tapAnchor(driver, UI_ANCHORS.owlOpenButton)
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

    await backToGame(driver)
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
    const sStart = g.resolvePointToScreen(UI_ANCHORS.sellShelfSwipeRightStart)
    const sEnd = g.resolvePointToScreen(UI_ANCHORS.sellShelfSwipeRightEnd)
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

const _reopenShop = async (driver, shopAnchor = UI_ANCHORS.sellStallOpenButton, scrollStart = true) => {
    await backToGame(driver)
    if (!(await _sleepInterruptible(driver, 1.5))) return false
    await _tapAnchor(driver, shopAnchor)
    await driver.sleep(P('sell.openShopDelay'), { compensate: false })
    if (scrollStart) {
        await _scrollShopToStart(driver)
    }
    return !(driver.isStopped && driver.isStopped())
}

const _recoverStaleShop = async (driver, stallState, { shopAnchor = UI_ANCHORS.sellStallOpenButton, scrollStart = true } = {}) => {
    if (driver.isStopped && driver.isStopped()) return 'stopped'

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
        await _tapAnchor(driver, shopAnchor)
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
        const ok = await _reopenShop(driver, shopAnchor, scrollStart)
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

const _sell = async (driver, isAds = true, maxPrice = false) => {
    await driver.sleep(0.2, { compensate: false })
    for (let i = 0; i < 10; i++) {
        await _tapAnchor(driver, UI_ANCHORS.sellQuantityPlusButton)
        await driver.sleep(DelayTime, { compensate: false })
    }
    await driver.sleep(0.2, { compensate: false })
    const shouldMaxPrice = Boolean(maxPrice || driver?.maxSellPrice)
    if (shouldMaxPrice) {
        const holdMs = Math.max(200, Math.round(Number(P('sell.maxPriceHoldMs')) || 3000))
        await _longPressAnchor(driver, UI_ANCHORS.sellPricePlusButton, holdMs)
        await driver.sleep(0.2, { compensate: false })
    }
    if (!isAds) {
        await _tapAnchor(driver, UI_ANCHORS.sellAdsCheckbox)
        await driver.sleep(0.2, { compensate: false })
        await _tapAnchor(driver, UI_ANCHORS.sellConfirmButton)
        await driver.sleep(0.2, { compensate: false })
    } else {
        await _tapAnchor(driver, UI_ANCHORS.sellConfirmButton)
        await driver.sleep(0.2, { compensate: false })
    }
}
