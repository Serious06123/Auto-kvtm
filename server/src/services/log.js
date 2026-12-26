const fs = require('fs')
const { resolve, dirname } = require('path')
const moment = require('moment')

const MAX_LOG_BYTES = 5 * 1024 * 1024 // 5 MB max per log file
const TRIM_KEEP_BYTES = 1 * 1024 * 1024 // Keep last ~1 MB when trimming oversized logs

const logDir = resolve(__dirname, '../../../log')
const errFilePath = resolve(logDir, 'err.txt')
const errPrevFilePath = resolve(logDir, 'err.prev.txt')
const infoFilePath = resolve(logDir, 'info.txt')
const infoPrevFilePath = resolve(logDir, 'info.prev.txt')
const appiumFilePath = resolve(logDir, 'appium.txt')

function ensureLogDir() {
    if (!fs.existsSync(logDir)) {
        fs.mkdirSync(logDir, { recursive: true })
    }
}

ensureLogDir()

function rotateIfOversized(filePath, prevPath) {
    try {
        if (!fs.existsSync(filePath)) return
        const stat = fs.statSync(filePath)
        if (stat.size <= MAX_LOG_BYTES) return
        const fd = fs.openSync(filePath, 'r')
        try {
            const readLen = Math.min(stat.size, TRIM_KEEP_BYTES)
            const buf = Buffer.alloc(readLen)
            fs.readSync(fd, buf, 0, readLen, stat.size - readLen)
            if (prevPath) {
                fs.copyFileSync(filePath, prevPath)
            }
            const marker = `[LOG_ROTATED ${moment().format('YYYY-MM-DD HH:mm:ss')} prevSize=${stat.size}B]\n`
            fs.writeFileSync(filePath, marker + buf.toString('utf8'), 'utf8')
        } finally {
            fs.closeSync(fd)
        }
    } catch (_) {
        // Never crash app on log rotation failure
    }
}

function appendLine(filePath, prevPath, msg) {
    try {
        ensureLogDir()
        rotateIfOversized(filePath, prevPath)
        const ts = moment().format('YYYY-MM-DD HH:mm:ss.SSS')
        fs.appendFileSync(filePath, `${ts} : ${String(msg)}\n`, 'utf8')
    } catch (_) {
        // Never crash app on logging failure
    }
}

function logErrMsg(msg) {
    appendLine(errFilePath, errPrevFilePath, msg)
}

function logInfoMsg(msg) {
    appendLine(infoFilePath, infoPrevFilePath, msg)
}

function rotateOnStart(filePath, prevPath) {
    try {
        ensureLogDir()
        if (fs.existsSync(filePath)) {
            const stat = fs.statSync(filePath)
            if (stat.size > 0) {
                fs.copyFileSync(filePath, prevPath)
            }
        }
        fs.writeFileSync(filePath, '', 'utf8')
    } catch (_) {
        // Ignore rotation failure
    }
}

function clearErrMsg() {
    rotateOnStart(errFilePath, errPrevFilePath)
}

function clearInfoMsg() {
    rotateOnStart(infoFilePath, infoPrevFilePath)
}

function readTailLines(filePath, maxLines = 20, maxBytes = 64 * 1024) {
    try {
        if (!filePath || !fs.existsSync(filePath)) return ''
        const stat = fs.statSync(filePath)
        if (stat.size === 0) return ''
        const readLen = Math.min(stat.size, maxBytes)
        const fd = fs.openSync(filePath, 'r')
        let raw = ''
        try {
            const buf = Buffer.alloc(readLen)
            fs.readSync(fd, buf, 0, readLen, stat.size - readLen)
            raw = buf.toString('utf8')
        } finally {
            fs.closeSync(fd)
        }
        const lines = raw.split(/\r?\n/).filter((l) => l.trim() !== '')
        if (lines.length === 0) return ''
        return lines.slice(-Math.max(1, maxLines)).join('\n')
    } catch (_) {
        return ''
    }
}

module.exports = {
    logErrMsg,
    logInfoMsg,
    clearErrMsg,
    clearInfoMsg,
    readTailLines,
    errFilePath,
    errPrevFilePath,
    infoFilePath,
    infoPrevFilePath,
    appiumFilePath,
    MAX_LOG_BYTES,
}
