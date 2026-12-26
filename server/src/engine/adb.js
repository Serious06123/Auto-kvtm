const Bluebird = require('bluebird')
const fs = require('fs')
const path = require('path')
const { execFileSync } = require('child_process')
const { runExecFileAsync, runSpawnArgs } = require('../helper/shell')
const { logErrMsg } = require('../services/log')

const getAdbPath = () => {
    const platform = process.platform;
    if (platform === 'win32') {
        return path.join(__dirname, '../../../bin/platform-tools/adb.exe')
    } else if (platform === 'darwin') {
        return path.join(__dirname, '../../../bin/platform-tools/adb-mac') // Rename your mac binary to this
    } else {
        return path.join(__dirname, '../../../bin/platform-tools/adb-linux') // Rename your linux binary to this
    }
}

const isValidDeviceId = (deviceId) => {
    return (
        typeof deviceId === 'string' &&
        deviceId.length > 0 &&
        deviceId.length <= 128 &&
        /^[a-zA-Z0-9._:-]+$/.test(deviceId) &&
        !deviceId.startsWith('-')
    )
}

const sanitizeDeviceId = (deviceId) => {
    return String(deviceId || 'unknown').replace(/[^a-zA-Z0-9._-]/g, '_')
}

const assertValidDeviceId = (deviceId) => {
    if (!isValidDeviceId(deviceId)) {
        throw new Error(`Invalid deviceId: ${String(deviceId)}`)
    }
}

const parseWmSize = (output) => {
    if (!output || typeof output !== 'string') return null
    const overrideMatch = output.match(/Override size:\s*(\d+)\s*x\s*(\d+)/i)
    const physicalMatch = output.match(/Physical size:\s*(\d+)\s*x\s*(\d+)/i)
    const matched = overrideMatch || physicalMatch
    if (!matched) return null
    const width = Number(matched[1])
    const height = Number(matched[2])
    if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) {
        return null
    }
    return { width, height }
}

// Auto detect available ADB port to avoid conflict
const detectAdbPort = () => {
    if (process.env.ANDROID_ADB_SERVER_PORT) {
        console.log(`[ADB] Using pre-configured ADB port: ${process.env.ANDROID_ADB_SERVER_PORT}`)
        return
    }
    const adbBin = getAdbPath()
    const portsToTry = [5037, 5038, 5039, 5040, 5041, 5042, 5043, 5044, 5045]
    for (const port of portsToTry) {
        try {
            // Run a quick check using start-server on the specific port with a timeout
            execFileSync(adbBin, ['-P', String(port), 'start-server'], { stdio: 'ignore', timeout: 4000 })
            process.env.ANDROID_ADB_SERVER_PORT = port.toString()
            console.log(`[ADB] Successfully connected/started ADB daemon on port ${port}`)
            return
        } catch (err) {
            console.log(`[ADB] Port ${port} failed to start-server or in use, trying next...`)
        }
    }
    // Fallback if everything fails
    process.env.ANDROID_ADB_SERVER_PORT = '5037'
    console.log(`[ADB] All probed ports failed, falling back to default port 5037`)
}

detectAdbPort()

const adbBin = getAdbPath()

const getDeviceNameById = async (deviceId) => {
    if (!isValidDeviceId(deviceId) || !deviceId.includes('emulator')) return deviceId
    try {
        switch (process.platform) {
            case 'darwin': {
                const output = await runExecFileAsync(adbBin, ['-s', deviceId, 'emu', 'avd', 'name'])
                return output.match(/([^\r\n]+)/g)[0].replaceAll('_', ' ')
            }
            default:
                return deviceId
        }
    }
    catch (err) {
        logErrMsg(`Error getting device - ${deviceId}: ${err.message}`)
        return deviceId
    }
}

class ADBHelper {
    static getDevices = async () => {
        const ignoreText = ['device', 'offline']
        const output = await runExecFileAsync(adbBin, ['devices'])
        const deviceIds = output
            .substring(output.indexOf('\n') + 1)
            .match(/[\S]+/g)
            ?.filter((text) => !ignoreText.includes(text)) ?? []

        return await Bluebird.map(deviceIds, async (id) => ({
            id: id,
            name: await getDeviceNameById(id),
        }))
    }

    static getDeviceState = async (deviceId) => {
        if (!isValidDeviceId(deviceId)) return 'invalid_id'
        try {
            const out = await runExecFileAsync(adbBin, ['-s', deviceId, 'get-state'], { timeout: 3000 })
            return String(out || '').trim() || 'unknown'
        } catch (err) {
            const msg = String((err && (err.stderr || err.message)) || err || '').trim().replace(/\s+/g, ' ')
            if (/not found/i.test(msg)) return 'not_found'
            if (/offline/i.test(msg)) return 'offline'
            if (/unauthorized/i.test(msg)) return 'unauthorized'
            return msg ? `error:${msg.slice(0, 80)}` : 'unknown_error'
        }
    }

    static getRuntimeDiag = async (deviceId) => {
        const state = await ADBHelper.getDeviceState(deviceId)
        if (state !== 'device') {
            return { state, gamePid: '?', uia2Pid: '?' }
        }
        const readPid = async (pkg) => {
            try {
                const out = await runExecFileAsync(adbBin, ['-s', deviceId, 'shell', 'pidof', pkg], { timeout: 3000 })
                return String(out || '').trim().replace(/\s+/g, ',') || 'dead'
            } catch (_) {
                return 'dead'
            }
        }
        const [gamePid, uia2Pid] = await Promise.all([
            readPid('vn.kvtm.js'),
            readPid('io.appium.uiautomator2.server'),
        ])
        return { state, gamePid, uia2Pid }
    }

    static screenCap = async (deviceId, outputPath) => {
        assertValidDeviceId(deviceId)
        const stdout = await runExecFileAsync(
            adbBin,
            ['-s', deviceId, 'exec-out', 'screencap', '-p'],
            { encoding: 'buffer', maxBuffer: 25 * 1024 * 1024 }
        )
        fs.writeFileSync(outputPath, stdout)
    }

    static screencapBuffer = async (deviceId) => {
        assertValidDeviceId(deviceId)
        return await runExecFileAsync(
            adbBin,
            ['-s', deviceId, 'exec-out', 'screencap', '-p'],
            { encoding: 'buffer', maxBuffer: 25 * 1024 * 1024 }
        )
    }

    static tap = async (deviceId, x, y) => {
        assertValidDeviceId(deviceId)
        const ix = Math.max(0, Math.round(Number(x) || 0))
        const iy = Math.max(0, Math.round(Number(y) || 0))
        await runExecFileAsync(adbBin, ['-s', deviceId, 'shell', 'input', 'tap', String(ix), String(iy)])
    }

    static swipe = async (deviceId, x1, y1, x2, y2, durationMs = 300) => {
        assertValidDeviceId(deviceId)
        const args = [
            '-s', deviceId, 'shell', 'input', 'swipe',
            String(Math.max(0, Math.round(Number(x1) || 0))),
            String(Math.max(0, Math.round(Number(y1) || 0))),
            String(Math.max(0, Math.round(Number(x2) || 0))),
            String(Math.max(0, Math.round(Number(y2) || 0))),
            String(Math.max(50, Math.round(Number(durationMs) || 300))),
        ]
        await runExecFileAsync(adbBin, args)
    }

    static pressKey = async (deviceId, keyCode = 4) => {
        assertValidDeviceId(deviceId)
        const code = Math.max(0, Math.round(Number(keyCode) || 4))
        await runExecFileAsync(adbBin, ['-s', deviceId, 'shell', 'input', 'keyevent', String(code)])
    }

    static screenRecord = (deviceId, outputHandler = null) => {
        assertValidDeviceId(deviceId)
        const streamProcess = runSpawnArgs(adbBin, ['-s', deviceId, 'exec-out', 'screenrecord', '--output-format=h264', '-'])
        streamProcess.stdout.on('data', (data) => {
            outputHandler && outputHandler(data)
        })

        return streamProcess
    }
    static isPackageInstalled = async (deviceId, packageName) => {
        try {
            assertValidDeviceId(deviceId)
            const output = await runExecFileAsync(adbBin, ['-s', deviceId, 'shell', 'pm', 'list', 'packages', String(packageName)])
            return output.includes(`package:${packageName}`)
        } catch (err) {
            return false
        }
    }

    static getScreenSize = async (deviceId) => {
        assertValidDeviceId(deviceId)
        const output = await runExecFileAsync(adbBin, ['-s', deviceId, 'shell', 'wm', 'size'])
        const baseSize = parseWmSize(output)
        if (!baseSize) return null

        // Kiểm tra hướng xoay thực tế: ảnh chụp gần nhất hoặc SurfaceOrientation từ dumpsys
        try {
            const safeName = sanitizeDeviceId(deviceId)
            const cachedPng = path.resolve(__dirname, `../../screen/${safeName}.png`)
            if (fs.existsSync(cachedPng)) {
                const fd = fs.openSync(cachedPng, 'r')
                try {
                    const hdr = Buffer.alloc(24)
                    const bytesRead = fs.readSync(fd, hdr, 0, 24, 0)
                    if (bytesRead === 24 && hdr[0] === 0x89 && hdr[1] === 0x50 && hdr[2] === 0x4e && hdr[3] === 0x47) {
                        const pngW = hdr.readUInt32BE(16)
                        const pngH = hdr.readUInt32BE(20)
                        const sameDims =
                            (pngW === baseSize.width && pngH === baseSize.height) ||
                            (pngW === baseSize.height && pngH === baseSize.width)
                        if (sameDims && pngW > 0 && pngH > 0) {
                            return { width: pngW, height: pngH }
                        }
                    }
                } finally {
                    fs.closeSync(fd)
                }
            }
        } catch (_) {}

        try {
            const dispOut = await runExecFileAsync(adbBin, ['-s', deviceId, 'shell', 'dumpsys', 'input'])
            const orientMatch = dispOut.match(/SurfaceOrientation:\s*(\d)/i)
            if (orientMatch) {
                const orient = Number(orientMatch[1])
                if ((orient === 1 || orient === 3) && baseSize.height > baseSize.width) {
                    return { width: baseSize.height, height: baseSize.width }
                }
            }
        } catch (_) {}

        return baseSize
    }

    static tapPercent = async (deviceId, xPercent, yPercent) => {
        assertValidDeviceId(deviceId)
        const xNum = Number(xPercent)
        const yNum = Number(yPercent)
        if (!Number.isFinite(xNum) || !Number.isFinite(yNum) || xNum < 0 || xNum > 100 || yNum < 0 || yNum > 100) {
            const err = new Error('Coordinates xPercent and yPercent must be finite numbers in [0, 100]')
            err.statusCode = 400
            throw err
        }
        const size = await ADBHelper.getScreenSize(deviceId)
        if (!size) {
            throw new Error(`Không đọc được kích thước màn hình thiết bị ${deviceId} từ ADB`)
        }
        const pxX = Math.max(0, Math.min(size.width - 1, Math.round((size.width * xNum) / 100)))
        const pxY = Math.max(0, Math.min(size.height - 1, Math.round((size.height * yNum) / 100)))
        await runExecFileAsync(adbBin, ['-s', deviceId, 'shell', 'input', 'tap', String(pxX), String(pxY)])
        return {
            deviceId,
            xPercent: xNum,
            yPercent: yNum,
            pxX,
            pxY,
            width: size.width,
            height: size.height,
        }
    }
}

module.exports = {
    ADBHelper,
    isValidDeviceId,
    sanitizeDeviceId,
    parseWmSize,
}
