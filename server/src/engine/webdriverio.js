const { remote } = require('webdriverio')
const { resolve } = require('path')
const { findCoordinates } = require('./image')
const { sanitizeDeviceId } = require('./adb')
const { createGeometry } = require('./geometry')
const { logErrMsg } = require('../services/log')
const { P } = require('../services/params')

const Base64Regex = /^([0-9a-zA-Z+/]{4})*(([0-9a-zA-Z+/]{2}==)|([0-9a-zA-Z+/]{3}=))?$/
const SupportRecordVideo = false
const MAX_ACCUMULATED_DELAY_MS = 5000

const getRandomInt = (min, max) => {
    min = Math.ceil(min)
    max = Math.floor(max)
    return Math.floor(Math.random() * (max - min + 1)) + min
}

// speedMultiplier nhân vào thời gian DI CHUYỂN ngón tay (duration của action/swipe).
// 1x = tốc độ gốc, 2x = chậm gấp đôi. KHÔNG nhân vào sleep.
const resolveSpeedMultiplier = (multiplierOverride = null) => {
    if (multiplierOverride !== null && multiplierOverride !== undefined && multiplierOverride !== '') {
        const n = Number(multiplierOverride)
        if (!isNaN(n) && n >= 1) {
            return Math.min(3, n)
        }
    }
    return Number(P('global.speedMultiplier')) || 1.0
}

const getSafeDuration = (duration, multiplierOverride = null) => {
    const raw = Number(duration)
    const valid = isNaN(raw) ? 0 : raw
    const minStep = Number(P('image.minStepDuration')) || 20
    const multiplier = resolveSpeedMultiplier(multiplierOverride)
    return Math.max(minStep, Math.round(valid * multiplier))
}

const getDurationDelta = (duration, multiplierOverride = null) => {
    const raw = Number(duration)
    const valid = isNaN(raw) ? 0 : raw
    const minStep = Number(P('image.minStepDuration')) || 20
    const actual = getSafeDuration(valid, multiplierOverride)
    const orig = Math.max(minStep, Math.round(valid))
    return Math.max(0, actual - orig)
}

const randOffset = () => {
    const o = Math.round(Number(P('image.tapRandomOffset')) || 0)
    if (o <= 0) return 0
    return getRandomInt(-o, o)
}

class Driver {
    constructor(driver, deviceId) {
        this.driver = driver
        this.deviceId = deviceId
        this.width = 0
        this.height = 0
        this._cachedGeometry = null
        this.accumulatedDelay = 0
        this.speedMultiplierOverride = null
        this.waitIfPaused = null
        this.setStep = null
        this.lastTappedPoint = null
        this.appendLog = null
        this.currentFloor = 0
        this.logicalFloor = 0
        this.actualFloor = 0
        this.lastCommand = null
    }

    _trackCmd = async (name, detail, fn) => {
        const cmd = {
            name: String(name || 'cmd'),
            detail: String(detail || '').slice(0, 80),
            startedAt: Date.now(),
            durationMs: null,
            ok: null,
            error: null,
        }
        this.lastCommand = cmd
        try {
            const res = await fn()
            cmd.ok = true
            return res
        } catch (err) {
            cmd.ok = false
            cmd.error = String(err && err.message ? err.message : err).replace(/\s+/g, ' ').slice(0, 100)
            throw err
        } finally {
            cmd.durationMs = Date.now() - cmd.startedAt
        }
    }

    getLastCommandSummary = (now = Date.now()) => {
        const cmd = this.lastCommand
        if (!cmd) return 'none'
        const label = cmd.detail ? `${cmd.name}(${cmd.detail})` : cmd.name
        if (cmd.ok === null) {
            return `${label} RUNNING ${Math.max(0, Math.round((now - cmd.startedAt) / 1000))}s`
        }
        const agoSec = Math.max(0, Math.round((now - (cmd.startedAt + (cmd.durationMs || 0))) / 1000))
        if (cmd.ok) return `${label} OK ${cmd.durationMs}ms (${agoSec}s trước)`
        return `${label} FAIL(${cmd.error}) ${cmd.durationMs}ms (${agoSec}s trước)`
    }

    startRecordingScreen = async () => {
        if (!SupportRecordVideo) return
        await this.driver.startRecordingScreen({ timeLimit: 30 * 60 })
    }

    stopRecordingScreen = async (key) => {
        if (!SupportRecordVideo) return
        const safeId = sanitizeDeviceId(this.deviceId)
        const path = resolve(__dirname, `../../screen/${safeId}_${key}.mp4`)
        try {
            await this.driver.saveRecordingScreen(path)
        } catch (err) {
            logErrMsg(`Error saving recording to ${this.deviceId}_${key}: ${err.toString()}`)
        }
    }

    syncWindowSize = (width, height) => {
        const w = Math.round(Number(width) || 0)
        const h = Math.round(Number(height) || 0)
        if (w > 0 && h > 0 && (this.width !== w || this.height !== h)) {
            this.width = w
            this.height = h
            this._cachedGeometry = createGeometry(w, h)
        }
    }

    setCurrentWindowSize = async () => {
        const { width, height } = await this._trackCmd('getWindowSize', '', () => this.driver.getWindowSize())
        this.syncWindowSize(width, height)
    }

    getGeometry = () => {
        const w = this.width > 0 ? this.width : 1280
        const h = this.height > 0 ? this.height : 720
        if (
            !this._cachedGeometry ||
            this._cachedGeometry.rawWidth !== w ||
            this._cachedGeometry.rawHeight !== h
        ) {
            this._cachedGeometry = createGeometry(w, h)
        }
        return this._cachedGeometry
    }

    getSpeedMultiplier = () => resolveSpeedMultiplier(this.speedMultiplierOverride)

    getX = (x) => Math.round((this.width * (Number(x) || 0)) / 100.0) + randOffset()
    getY = (y) => Math.round((this.height * (Number(y) || 0)) / 100.0) + randOffset()

    _applyPostTapDelay = async () => {
        const postTapDelay = Number(P('image.postTapDelay'))
        if (!isNaN(postTapDelay) && postTapDelay > 0) {
            const multiplier = resolveSpeedMultiplier(this.speedMultiplierOverride)
            const baseMs = Math.round(postTapDelay * 1000)
            const actualMs = Math.round(baseMs * (multiplier > 1 ? multiplier : 1.0))
            const delta = Math.max(0, actualMs - baseMs)
            if (P('global.dynamicSleepCompensation')) {
                this.accumulatedDelay = Math.min(MAX_ACCUMULATED_DELAY_MS, (this.accumulatedDelay || 0) + delta)
            } else {
                this.accumulatedDelay = 0
            }
            await this.driver.pause(actualMs)
        }
    }

    tapPx = async (px, py) => {
        let pointX = Math.round(Number(px) || 0) + randOffset()
        let pointY = Math.round(Number(py) || 0) + randOffset()
        if (this.width > 0) {
            pointX = Math.max(0, Math.min(this.width - 1, pointX))
        }
        if (this.height > 0) {
            pointY = Math.max(0, Math.min(this.height - 1, pointY))
        }
        await this._trackCmd('mobile:clickGesture', `${pointX},${pointY}`, () =>
            this.driver.executeScript('mobile:clickGesture', [{ x: pointX, y: pointY }])
        )
        await this._applyPostTapDelay()
    }

    tapAnchor = async (region) => {
        const g = this.getGeometry()
        const pt = g.resolvePointToScreen(region)
        await this.tapPx(pt.x, pt.y)
        return pt
    }

    longPressPx = async (px, py, durationMs = 3000) => {
        let pointX = Math.round(Number(px) || 0) + randOffset()
        let pointY = Math.round(Number(py) || 0) + randOffset()
        if (this.width > 0) {
            pointX = Math.max(0, Math.min(this.width - 1, pointX))
        }
        if (this.height > 0) {
            pointY = Math.max(0, Math.min(this.height - 1, pointY))
        }
        const holdMs = Math.max(200, Math.round(Number(durationMs) || 3000))
        await this._trackCmd('longPress', `${pointX},${pointY},${holdMs}ms`, () =>
            this.driver
                .action('pointer', { parameters: { pointerType: 'touch' } })
                .move({ duration: 0, x: pointX, y: pointY })
                .down()
                .pause(holdMs)
                .up()
                .perform()
        )
        await this._applyPostTapDelay()
    }

    longPressAnchor = async (region, durationMs = 3000) => {
        const g = this.getGeometry()
        const pt = g.resolvePointToScreen(region)
        await this.longPressPx(pt.x, pt.y, durationMs)
        return pt
    }

    tap = async (x, y) => {
        let pointX = this.getX(x)
        let pointY = this.getY(y)
        if (this.width > 0) {
            pointX = Math.max(0, Math.min(this.width - 1, pointX))
        }
        if (this.height > 0) {
            pointY = Math.max(0, Math.min(this.height - 1, pointY))
        }
        await this._trackCmd('mobile:clickGesture', `${pointX},${pointY}`, () =>
            this.driver.executeScript('mobile:clickGesture', [{ x: pointX, y: pointY }])
        )
        await this._applyPostTapDelay()
    }

    press = async (key) => {
        await this._trackCmd('mobile:pressKey', `key=${key}`, () =>
            this.driver.executeScript('mobile:pressKey', [{ keycode: key }])
        )
    }

    finish = async () => {
        await this._trackCmd('deleteSession', '', () => this.driver.deleteSession())
    }

    openApp = async (id) => {
        await this._trackCmd('mobile:activateApp', String(id || ''), () =>
            this.driver.executeScript('mobile:activateApp', [{ appId: id }])
        )
    }

    closeApp = async (id) => {
        await this._trackCmd('mobile:terminateApp', String(id || ''), () =>
            this.driver.executeScript('mobile:terminateApp', [{ appId: id, options: { timeout: 5000 } }])
        )
    }

    sleep = async (s, options = {}) => {
        if (typeof this.waitIfPaused === 'function') {
            await this.waitIfPaused()
        }
        const { compensate = true } = options
        const raw = Number(s)
        const targetMs = Math.max(0, Math.round((isNaN(raw) ? 0 : raw) * 1000))
        if (!P('global.dynamicSleepCompensation')) {
            this.accumulatedDelay = 0
            await this.driver.pause(targetMs)
            return
        }
        if (!compensate) {
            await this.driver.pause(targetMs)
            return
        }
        const currentDelay = Math.max(0, Number(this.accumulatedDelay) || 0)
        const deduct = Math.min(targetMs, currentDelay)
        const actualMs = targetMs - deduct
        this.accumulatedDelay = Math.max(0, currentDelay - deduct)
        await this.driver.pause(actualMs)
    }

    screenshot = async () => {
        const base64 = await this._trackCmd('screenshot', '', () => this.driver.takeScreenshot())
        if (Base64Regex.test(base64)) {
            return Buffer.from(base64, 'base64')
        }
        return Buffer.from(String(base64), 'base64')
    }

    /**
     * Controlled W3C touch drag with brake-hold at destination to eliminate Cocos2d scroll inertia.
     */
    swipePx = async (start, end, durationMs = 300, brakeHoldMs = 50) => {
        const sx = Math.max(0, Math.min((this.width || 1280) - 1, Math.round(start.x)))
        const sy = Math.max(0, Math.min((this.height || 720) - 1, Math.round(start.y)))
        const ex = Math.max(0, Math.min((this.width || 1280) - 1, Math.round(end.x)))
        const ey = Math.max(0, Math.min((this.height || 720) - 1, Math.round(end.y)))
        const moveDur = Math.max(80, Math.round(Number(durationMs) || 300))
        const holdDur = Math.max(0, Math.round(Number(brakeHoldMs) || 0))

        let actionChain = this.driver
            .action('pointer', { parameters: { pointerType: 'touch' } })
            .move({ duration: 0, x: sx, y: sy })
            .down()
            .pause(20)
            .move({ duration: moveDur, x: ex, y: ey })
        if (holdDur > 0) {
            actionChain = actionChain.pause(holdDur)
        }
        actionChain = actionChain.up()
        await this._trackCmd('swipePx', `${sx},${sy}->${ex},${ey}/${moveDur}ms`, () => actionChain.perform())
    }

    swipe = async (pointA, pointB, direction, options = {}) => {
        const { scaleSpeed = true } = options
        const left = Math.min(pointA.x, pointB.x)
        const top = Math.min(pointA.y, pointB.y)
        const width = Math.max(Math.abs(pointA.x - pointB.x), 1)
        const height = Math.max(Math.abs(pointA.y - pointB.y), 1)

        const multiplier = scaleSpeed ? resolveSpeedMultiplier(this.speedMultiplierOverride) : 1.0
        const configuredSpeed = Number(P('scroll.swipeSpeed')) || 0
        const baseSpeed = configuredSpeed > 0 ? configuredSpeed : 5000
        const speed = multiplier > 1 ? Math.max(500, Math.round(baseSpeed / multiplier)) : configuredSpeed

        const percent = Number(P('scroll.swipePercent')) || 1.0
        const pixelW = this.width > 0 ? Math.round((this.width * width) / 100.0) : Math.round(width * 10)
        const pixelH = this.height > 0 ? Math.round((this.height * height) / 100.0) : Math.round(height * 10)
        const distance = Math.max(1, (direction === 'left' || direction === 'right' ? pixelW : pixelH) * percent)

        if (multiplier > 1) {
            const actualSpeed = Math.max(500, Math.round(baseSpeed / multiplier))
            const tOrig = Math.round((distance / baseSpeed) * 1000)
            const tActual = Math.round((distance / actualSpeed) * 1000)
            const delta = Math.max(0, tActual - tOrig)
            if (P('global.dynamicSleepCompensation')) {
                this.accumulatedDelay = Math.min(MAX_ACCUMULATED_DELAY_MS, (this.accumulatedDelay || 0) + delta)
            } else {
                this.accumulatedDelay = 0
            }
        } else if (!P('global.dynamicSleepCompensation')) {
            this.accumulatedDelay = 0
        }

        const rawLeft = this.width > 0 ? Math.round((this.width * (Number(left) || 0)) / 100.0) : Math.round(left * 10)
        const rawTop = this.height > 0 ? Math.round((this.height * (Number(top) || 0)) / 100.0) : Math.round(top * 10)
        const leftPx = this.width > 0 ? Math.max(0, Math.min(this.width - 1, rawLeft)) : Math.max(0, rawLeft)
        const topPx = this.height > 0 ? Math.max(0, Math.min(this.height - 1, rawTop)) : Math.max(0, rawTop)
        const widthPx = this.width > 0 ? Math.min(this.width - leftPx, Math.max(1, pixelW)) : Math.max(1, pixelW)
        const heightPx = this.height > 0 ? Math.min(this.height - topPx, Math.max(1, pixelH)) : Math.max(1, pixelH)

        await this._trackCmd('mobile:swipeGesture', `${direction}@${leftPx},${topPx},${widthPx}x${heightPx}`, () =>
            this.driver.executeScript('mobile:swipeGesture', [
                {
                    left: leftPx,
                    top: topPx,
                    width: widthPx,
                    height: heightPx,
                    direction,
                    percent,
                    ...(speed > 0 ? { speed } : {}),
                },
            ])
        )
    }

    actionPx = async (points) => {
        if (!Array.isArray(points) || points.length === 0) return
        const validPoints = points.filter((p) => p && typeof p === 'object')
        if (validPoints.length === 0) return

        const maxW = this.width > 0 ? this.width - 1 : 9999
        const maxH = this.height > 0 ? this.height - 1 : 9999
        const clampX = (v) => Math.max(0, Math.min(maxW, Math.round(Number(v) || 0)))
        const clampY = (v) => Math.max(0, Math.min(maxH, Math.round(Number(v) || 0)))

        let actionChain = this.driver.action('pointer', { parameters: { pointerType: 'touch' } })
        let deltaSum = 0

        const startPoint = validPoints[0]
        deltaSum += getDurationDelta(startPoint.duration, this.speedMultiplierOverride)
        actionChain = actionChain
            .move({
                duration: getSafeDuration(startPoint.duration, this.speedMultiplierOverride),
                x: clampX(startPoint.x),
                y: clampY(startPoint.y),
            })
            .down()
            .pause(P('image.touchHoldTime'))

        if (validPoints.length === 1) {
            actionChain = actionChain.up()
        } else {
            for (let i = 1; i < validPoints.length - 1; i++) {
                const { duration, x, y } = validPoints[i]
                deltaSum += getDurationDelta(duration, this.speedMultiplierOverride)
                actionChain = actionChain.move({
                    duration: getSafeDuration(duration, this.speedMultiplierOverride),
                    x: clampX(x),
                    y: clampY(y),
                })
            }

            const lastPoint = validPoints[validPoints.length - 1]
            deltaSum += getDurationDelta(lastPoint.duration, this.speedMultiplierOverride)
            actionChain = actionChain
                .move({
                    duration: getSafeDuration(lastPoint.duration, this.speedMultiplierOverride),
                    x: clampX(lastPoint.x),
                    y: clampY(lastPoint.y),
                })
                .pause(P('image.touchHoldTime'))
                .up()
        }

        if (P('global.dynamicSleepCompensation')) {
            this.accumulatedDelay = Math.min(MAX_ACCUMULATED_DELAY_MS, (this.accumulatedDelay || 0) + deltaSum)
        } else {
            this.accumulatedDelay = 0
        }

        await this._trackCmd('actionPx', `${validPoints.length}pts`, () => actionChain.perform())
    }

    action = async (points) => {
        if (!Array.isArray(points) || points.length === 0) return
        const validPoints = points.filter((p) => p && typeof p === 'object')
        if (validPoints.length === 0) return

        let actionChain = this.driver.action('pointer', { parameters: { pointerType: 'touch' } })
        let deltaSum = 0

        const startPoint = validPoints[0]
        deltaSum += getDurationDelta(startPoint.duration, this.speedMultiplierOverride)
        actionChain = actionChain
            .move({ duration: getSafeDuration(startPoint.duration, this.speedMultiplierOverride), x: this.getX(startPoint.x), y: this.getY(startPoint.y) })
            .down()
            .pause(P('image.touchHoldTime'))

        if (validPoints.length === 1) {
            actionChain = actionChain.up()
        } else {
            for (let i = 1; i < validPoints.length - 1; i++) {
                const { duration, x, y } = validPoints[i]
                deltaSum += getDurationDelta(duration, this.speedMultiplierOverride)
                actionChain = actionChain.move({ duration: getSafeDuration(duration, this.speedMultiplierOverride), x: this.getX(x), y: this.getY(y) })
            }

            const lastPoint = validPoints[validPoints.length - 1]
            deltaSum += getDurationDelta(lastPoint.duration, this.speedMultiplierOverride)
            actionChain = actionChain
                .move({ duration: getSafeDuration(lastPoint.duration, this.speedMultiplierOverride), x: this.getX(lastPoint.x), y: this.getY(lastPoint.y) })
                .pause(P('image.touchHoldTime'))
                .up()
        }

        if (P('global.dynamicSleepCompensation')) {
            this.accumulatedDelay = Math.min(MAX_ACCUMULATED_DELAY_MS, (this.accumulatedDelay || 0) + deltaSum)
        } else {
            this.accumulatedDelay = 0
        }

        await this._trackCmd('action', `${validPoints.length}pts`, () => actionChain.perform())
    }

    haveItemOnScreen = async (itemFilePath, findPosition = null, rate = null) => {
        if (!itemFilePath) return false
        let count = 0
        while (count++ < P('image.findRetry')) {
            const data = await this.screenshot()
            const points = await findCoordinates(data, itemFilePath, findPosition, rate)
            if (points.length > 0) {
                const best = points[points.length - 1]
                if (best.imgW && best.imgH) this.syncWindowSize(best.imgW, best.imgH)
                return true
            }
            await this.sleep(P('image.retryDelay'), { compensate: false })
        }
        return false
    }

    getCoordinateItemOnScreen = async (itemFilePath, findPosition = null, rate = null) => {
        if (!itemFilePath) return null
        let count = 0
        while (count++ < P('image.findRetry')) {
            const data = await this.screenshot()
            const points = await findCoordinates(data, itemFilePath, findPosition, rate)
            if (points.length > 0) {
                const best = points[points.length - 1]
                if (best.imgW && best.imgH) this.syncWindowSize(best.imgW, best.imgH)
                return { x: best.x, y: best.y, px: best.px, py: best.py, score: best.score }
            }
            await this.sleep(P('image.retryDelay'), { compensate: false })
        }
        return null
    }

    tapItemOnScreen = async (itemFilePath, findPosition = null, rate = null) => {
        if (!itemFilePath) return false
        let count = 0
        while (count++ < P('image.findRetry')) {
            const data = await this.screenshot()
            const points = await findCoordinates(data, itemFilePath, findPosition, rate)
            if (points.length > 0) {
                const target = points[points.length - 1]
                if (target.imgW && target.imgH) this.syncWindowSize(target.imgW, target.imgH)
                if (Number.isFinite(target.px) && Number.isFinite(target.py)) {
                    await this.tapPx(target.px, target.py)
                } else {
                    await this.tap(target.x, target.y)
                }
                this.lastTappedPoint = { x: target.x, y: target.y, px: target.px, py: target.py }
                return true
            }
            await this.sleep(P('image.retryDelay'), { compensate: false })
        }
        return false
    }
}

const connectAppium = async (capabilities) => {
    const wdOpts = {
        hostname: (process.env.APPIUM_HOST || '127.0.0.1').trim(),
        port: parseInt(String(process.env.APPIUM_PORT || '').trim(), 10) || 4723,
        path: '/wd/hub',
        logLevel: 'error',
        capabilities,
        transformRequest: (requestOptions) => {
            if (requestOptions.headers) {
                if (typeof requestOptions.headers.delete === 'function') {
                    requestOptions.headers.delete('Connection')
                    requestOptions.headers.delete('Content-Length')
                } else {
                    delete requestOptions.headers['Connection']
                    delete requestOptions.headers['Content-Length']
                    delete requestOptions.headers['connection']
                    delete requestOptions.headers['content-length']
                }
            }
            return requestOptions
        },
    }
    const driver = await remote(wdOpts)
    const deviceId = capabilities['appium:options']?.udid || capabilities['appium:udid'] || capabilities.udid
    return new Driver(driver, deviceId)
}

const SESSION_LOST_REGEX = /invalid session id|session not created|no such session|session is either terminated or not started|session terminated|ECONNREFUSED|ECONNRESET|socket hang up|EPIPE|ETIMEDOUT|instrumentation process is not running|cannot be proxied to UiAutomator2|Could not proxy command to the remote server|UiAutomator2 server/i

const isSessionLostError = (err) => {
    const msg = err && err.message ? err.message : String(err || '')
    return SESSION_LOST_REGEX.test(msg)
}

const classifySessionError = (err, opts = {}) => {
    if (opts.idleKilled) return 'idle_watchdog'
    if (opts.driverMissing) return 'driver_missing'
    const msg = err && err.message ? err.message : String(err || '')
    if (/instrumentation process|cannot be proxied to UiAutomator2|Could not proxy command to the remote server|UiAutomator2 server/i.test(msg)) {
        return 'uiautomator_crashed'
    }
    if (/ECONNREFUSED|ECONNRESET|socket hang up|EPIPE|ETIMEDOUT/i.test(msg)) {
        return 'appium_unreachable'
    }
    if (/invalid session id|session not created|no such session|session is either terminated or not started|session terminated/i.test(msg)) {
        return 'session_lost'
    }
    return 'script_error'
}

const KeyCode = { HOME: 3, BACK: 4 }

const SwipeDirection = { UP: 'up', DOWN: 'down', LEFT: 'left', RIGHT: 'right' }

module.exports = {
    KeyCode,
    SwipeDirection,
    connectAppium,
    Driver,
    SESSION_LOST_REGEX,
    isSessionLostError,
    classifySessionError,
}
