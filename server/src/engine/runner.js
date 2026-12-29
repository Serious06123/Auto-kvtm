const os = require('os');
const moment = require('moment');
const { logErrMsg, logInfoMsg, readTailLines, appiumFilePath } = require('../services/log');
const { connectAppium, isSessionLostError, classifySessionError } = require('./webdriverio');
const { writeLogData, getLogData, getDeviceData, writeDeviceData } = require('../services/data');
const { ADBHelper } = require('./adb');
const { P } = require('../services/params');
const statusBus = require('../services/statusBus');
const { sendAlert } = require('../services/notify');
const { sanitizeSensitiveText } = require('../services/feedback');
const stats = require('../services/stats');
const activityLog = require('../services/activityLog');
const tradeCoordinator = require('./tradeCoordinator');

const WATCHDOG_STABLE_RESET_MS = 15 * 60 * 1000;

const getRecoveryBackoffMs = (attemptInLoop = 1) => Math.min(30000, 3000 * Math.max(1, Math.round(Number(attemptInLoop) || 1)));

const maybeResetRecoveryCount = (entry, now = Date.now(), stableMs = WATCHDOG_STABLE_RESET_MS) => {
    if (!entry || !(entry.recoveryCount > 0) || !entry.lastRecoveryAt) return 0;
    if (now - entry.lastRecoveryAt < stableMs) return 0;
    const prev = entry.recoveryCount;
    entry.recoveryCount = 0;
    entry.lastRecoveryAt = null;
    return prev;
};

const getShortSessionId = (entry) => {
    const raw = entry?.sessionId || entry?.driver?.driver?.sessionId || '';
    return raw ? String(raw).slice(0, 8) : 'none';
};

const getProcessMemDiag = () => {
    try {
        const mem = process.memoryUsage();
        const rssMB = Math.round(mem.rss / (1024 * 1024));
        const heapMB = Math.round(mem.heapUsed / (1024 * 1024));
        const hostFreeMB = Math.round(os.freemem() / (1024 * 1024));
        const hostTotalMB = Math.round(os.totalmem() / (1024 * 1024));
        return `ram=${rssMB}MB(heap=${heapMB}MB), hostRam=${hostFreeMB}/${hostTotalMB}MB`;
    } catch (_) {
        return 'ram=?';
    }
};

const readAppiumTailSafe = (lines = 12) => {
    try {
        const tail = readTailLines(appiumFilePath, lines);
        return tail ? sanitizeSensitiveText(tail) : '';
    } catch (_) {
        return '';
    }
};

const formatSessionDiag = (entry, frequency = 0, maxRecoveries = 0, now = Date.now(), extra = {}) => {
    const idleSec = entry?.lastActivityAt ? Math.max(0, Math.round((now - entry.lastActivityAt) / 1000)) : 0;
    const uptimeMin = entry?.startedAt ? ((now - entry.startedAt) / 60000).toFixed(1) : '0.0';
    const maxRecLabel = maxRecoveries > 0 ? String(maxRecoveries) : '∞';
    const step = String(entry?.lastStep || '').replace(/\s+/g, ' ').slice(0, 60) || '?';
    const autoName = String(entry?.autoName || '').slice(0, 48);
    const lastCmd = (entry?.driver && typeof entry.driver.getLastCommandSummary === 'function')
        ? entry.driver.getLastCommandSummary(now)
        : (entry?.lastCmdSummary || 'none');
    const parts = [
        ...(autoName ? [`auto="${autoName}"`] : []),
        `vòng=${entry?.loopIndex || 0}/${frequency || '?'}`,
        `bước="${step}"`,
        `session=${getShortSessionId(entry)}`,
        `idle=${idleSec}s`,
        `uptime=${uptimeMin}m`,
        `errLiênTiếp=${entry?.consecutiveErrors || 0}`,
        `phụcHồi=${entry?.recoveryCount || 0}/${maxRecLabel}`,
        `tổngPhụcHồi=${entry?.totalRecoveries || 0}`,
        getProcessMemDiag(),
        `lastCmd="${lastCmd}"`,
    ];
    if (entry?.idleKilledSession) parts.push('idleKilled=true');
    if (!entry?.driver) parts.push('driver=null');
    if (extra.adb) parts.push(`adb=${extra.adb}`);
    if (extra.runtime) {
        if (extra.runtime.state) parts.push(`adb=${extra.runtime.state}`);
        if (extra.runtime.gamePid) parts.push(`gamePid=${extra.runtime.gamePid}`);
        if (extra.runtime.uia2Pid) parts.push(`uia2Pid=${extra.runtime.uia2Pid}`);
    }
    if (extra.errType) parts.push(`loại=${extra.errType}`);
    return parts.join(', ');
};

const firstStackLine = (err) => {
    if (!err || !err.stack) return '';
    const lines = String(err.stack).split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
    const frame = lines.find((l) => l.startsWith('at '));
    return frame ? frame.slice(0, 140) : '';
};

const sleepInterruptible = async (runner, deviceId, ms) => {
    let remaining = Math.max(0, Math.round(Number(ms) || 0));
    while (remaining > 0) {
        if (!runner.queue.some((x) => x.id === deviceId && x.isRunning)) return false;
        const chunk = Math.min(500, remaining);
        await new Promise((r) => setTimeout(r, chunk));
        remaining -= chunk;
    }
    return runner.queue.some((x) => x.id === deviceId && x.isRunning);
};

const checkOcrRequirement = (queue) => {
    try {
        const core = require('../games/sky-garden/core');
        const needOcr = queue.some(x => {
            if (!x.isRunning) return false;
            const params = x.params || {};
            const opts = params.gameOptions || {};
            return opts.kho1 || opts.kho2 || opts.xeBo || opts.khinhKhiCau || opts.giaoHangCuUseSupplier;
        });

        if (needOcr) {
            core.ensurePythonServer().catch((e) => {
                logErrMsg(`Failed to ensure Python Server: ${e}`);
            });
        } else {
            core.shutdownPythonServer().catch((e) => {
                logErrMsg(`Failed to shutdown Python Server: ${e}`);
            });
        }
    } catch (e) {
        logErrMsg(`Error checking OCR requirement: ${e}`);
    }
};

const appendDeviceLog = (deviceId, text, sessionId = null) => {
    try {
        const logData = getLogData();
        const idx = logData.findIndex(x => x.device === deviceId);
        if (idx !== -1) {
            logData[idx].logs += text;
            writeLogData(logData);
        }
    } catch (e) {
        logErrMsg(`Error appending log for ${deviceId}: ${e}`);
    }
    try {
        activityLog.appendSessionLog(deviceId, text, { sessionId });
    } catch (e) {
        logErrMsg(`Error appending activity log for ${deviceId}: ${e}`);
    }
    statusBus.appendLog(deviceId, text);
};

class Runner {
    constructor() {
        // Holds active sessions
        this.queue = [];
    }

    getAutoTool(gameKey) {
        const { listGameOption } = require('../services/data').getGamesData();
        if (listGameOption.some(x => x.key === gameKey && !x.disabled)) {
            return require(`../games/${gameKey}/index`);
        }
        return null;
    }

    isRunning(deviceId) {
        return this.queue.some(x => x.id === deviceId);
    }

    push(deviceId, argv) {
        this.queue.push({
            id: deviceId,
            params: argv,
            driver: null,
            isRunning: false,
            isPaused: false,
            stopAfterLoop: false,
            startedAt: null,
            lastActivityAt: Date.now(),
            lastRecoveryAt: null,
            lastStep: '',
            lastCmdSummary: 'none',
            autoName: '',
            sessionId: null,
            idleKilledSession: false,
            consecutiveErrors: 0,
            recoveryCount: 0,
            totalRecoveries: 0,
            loopIndex: 0,
        });
        return this;
    }

    pause(deviceId) {
        const entry = this.queue.find(x => x.id === deviceId);
        if (!entry) return false;
        entry.isPaused = true;
        appendDeviceLog(deviceId, `[Tạm dừng] Đã tạm dừng lúc ${moment().format('LTS')}\n`);
        statusBus.updateStatus(deviceId, {
            state: 'paused',
            isPaused: true,
            currentStep: 'Đang tạm dừng',
        });
        return true;
    }

    resume(deviceId) {
        const entry = this.queue.find(x => x.id === deviceId);
        if (!entry) return false;
        entry.isPaused = false;
        entry.lastActivityAt = Date.now();
        appendDeviceLog(deviceId, `[Tiếp tục] Tiếp tục chạy lúc ${moment().format('LTS')}\n`);
        statusBus.updateStatus(deviceId, {
            state: entry.stopAfterLoop ? 'stopping' : 'running',
            isPaused: false,
            currentStep: 'Tiếp tục chạy',
            lastActivityAt: entry.lastActivityAt,
        });
        return true;
    }

    stopGraceful(deviceId) {
        const entry = this.queue.find(x => x.id === deviceId);
        if (!entry) return false;
        entry.stopAfterLoop = true;
        entry.isPaused = false;
        appendDeviceLog(deviceId, `[Dừng mềm] Sẽ dừng sau khi hoàn tất vòng hiện tại (${moment().format('LTS')})\n`);
        statusBus.updateStatus(deviceId, {
            state: 'stopping',
            stopAfterLoop: true,
            isPaused: false,
            currentStep: 'Sẽ dừng sau vòng hiện tại',
        });
        return true;
    }

    attachDriverHooks(entry, driver, deviceId) {
        driver.isStopped = () => !this.queue.some(x => x.id === deviceId && x.isRunning);
        driver.waitIfPaused = async () => {
            while (
                entry.isRunning &&
                entry.isPaused &&
                !entry.stopAfterLoop &&
                this.queue.some(x => x.id === deviceId)
            ) {
                await new Promise(r => setTimeout(r, 400));
            }
        };
        driver.setStep = (step) => {
            entry.lastActivityAt = Date.now();
            entry.lastStep = String(step || '');
            statusBus.updateStatus(deviceId, {
                currentStep: entry.lastStep,
                lastActivityAt: entry.lastActivityAt,
            });
        };
        driver.appendLog = (msg) => {
            if (!msg) return;
            const line = String(msg).endsWith('\n') ? String(msg) : `${msg}\n`;
            appendDeviceLog(deviceId, line, entry.activitySessionId);
        };
        const overrideSpeed = Number(entry.params?.gameOptions?.speedMultiplierOverride);
        if (!isNaN(overrideSpeed) && overrideSpeed >= 1) {
            driver.speedMultiplierOverride = Math.min(3, overrideSpeed);
        }
    }

    async run(deviceId) {
        const startIndex = this.queue.findIndex(x => x.id === deviceId);
        if (startIndex === -1) return this;

        const initialEntry = this.queue[startIndex];
        initialEntry.isRunning = true;
        initialEntry.startedAt = Date.now();
        initialEntry.lastActivityAt = Date.now();
        checkOcrRequirement(this.queue);

        let watchdogTimer = null;
        let completedIterations = 0;
        let frequency = 1;
        let finalStatus = 'finished';

        try {
            const { params } = initialEntry;
            frequency = Number(params.gameOptions?.frequency) || 1;
            const autoLabel = Array.isArray(params.playlist) && params.playlist.length > 0
                ? `Playlist (${params.playlist.length} bước)`
                : (params.gameOptions?.runAuto || '');

            const actSession = activityLog.startSession({
                deviceId,
                game: params.selectedGame || '',
                autoName: autoLabel,
            });
            initialEntry.activitySessionId = actSession?.id || null;
            initialEntry.activityClosed = false;
            initialEntry.autoName = autoLabel;
            appendDeviceLog(
                deviceId,
                `[Bắt đầu] Game: ${params.selectedGame || '?'} | Auto: ${autoLabel || '?'} (${moment().format('LTS')})\n`,
                initialEntry.activitySessionId
            );

            statusBus.updateStatus(deviceId, {
                state: 'running',
                currentStep: 'Đang kết nối Appium...',
                loopIndex: 0,
                frequency,
                startedAt: initialEntry.startedAt,
                lastActivityAt: initialEntry.lastActivityAt,
                recoveryCount: 0,
                consecutiveErrors: 0,
                isPaused: false,
                stopAfterLoop: false,
                tradeRole: params.gameOptions?.deviceRole || 'normal',
            });

            // Initialize log
            let logData = getLogData();
            let logIndex = logData.findIndex(x => x.device === deviceId);
            if (logIndex < 0) {
                logData.push({ device: deviceId, logs: '' });
            } else {
                logData[logIndex].logs = '';
            }
            writeLogData(logData);

            // Check if Appium helper apps are already installed
            const hasSettings = await ADBHelper.isPackageInstalled(deviceId, 'io.appium.settings');
            const hasUiAutomator = await ADBHelper.isPackageInstalled(deviceId, 'io.appium.uiautomator2.server');
            const isAppiumInstalled = hasSettings && hasUiAutomator;

            const capabilities = {
                platformName: 'Android',
                'appium:options': {
                    udid: deviceId,
                    automationName: 'UiAutomator2',
                    adbPort: parseInt(process.env.ANDROID_ADB_SERVER_PORT || '5037', 10),
                    noReset: true,
                    disableWindowAnimation: true,
                    suppressKillServer: true,
                    clearDeviceLogsOnStart: true,
                    skipLogcatCapture: true,
                    allowDelayAdb: false,
                    newCommandTimeout: 0,
                    autoGrantPermissions: true,
                    ignoreUnimportantViews: true,
                    disableAndroidWatchers: true,
                    enforceAppInstall: false,
                    skipDeviceInitialization: isAppiumInstalled,
                    skipServerInstallation: isAppiumInstalled,
                    sessionOverride: true,
                    resetKeyboard: true,
                    disableSuppressAccessibilityService: true,
                    adbExecTimeout: 120000,
                    androidInstallTimeout: 120000,
                    enablePerformanceLogging: false,
                    logLevel: 'error',
                },
            };

            const appiumEndpoint = `${(process.env.APPIUM_HOST || '127.0.0.1').trim()}:${parseInt(String(process.env.APPIUM_PORT || '').trim(), 10) || 4723}`;
            let driver;
            try {
                driver = await connectAppium(capabilities);
            } catch (connErr) {
                const rt = await ADBHelper.getRuntimeDiag(deviceId);
                const connFailMsg = `[Lỗi kết nối Appium] (${deviceId}) endpoint=${appiumEndpoint}, auto="${autoLabel}", adb=${rt.state}, gamePid=${rt.gamePid}, uia2Pid=${rt.uia2Pid}, ${getProcessMemDiag()} | ${connErr.message}`;
                appendDeviceLog(deviceId, `${connFailMsg}\n`, initialEntry.activitySessionId);
                logErrMsg(connFailMsg);
                const appiumTail = readAppiumTailSafe(12);
                if (appiumTail) logErrMsg(`[appium.txt tail]\n${appiumTail}`);
                sendAlert('deviceOffline', {
                    deviceId,
                    title: 'Không thể kết nối thiết bị/Appium',
                    message: `${connErr.message} [adb=${rt.state}, gamePid=${rt.gamePid}, uia2Pid=${rt.uia2Pid}]`,
                }).catch(() => {});
                throw connErr;
            }

            const connectIdx = this.queue.findIndex(x => x.id === deviceId);
            if (connectIdx === -1 || !this.queue[connectIdx].isRunning) {
                try {
                    await driver.finish();
                } catch (e) {
                    logErrMsg(`Error finishing stale driver for ${deviceId}: ${e}`);
                }
                return this;
            }
            const activeEntry = this.queue[connectIdx];
            this.attachDriverHooks(activeEntry, driver, deviceId);
            activeEntry.driver = driver;
            activeEntry.sessionId = driver?.driver?.sessionId || null;
            activeEntry.idleKilledSession = false;
            activeEntry.lastActivityAt = Date.now();
            const startMsg = `[Phiên chạy] Đã kết nối Appium (${deviceId}): session=${getShortSessionId(activeEntry)}, endpoint=${appiumEndpoint}, auto="${autoLabel}", adbPort=${process.env.ANDROID_ADB_SERVER_PORT || '5037'}, loops=${frequency}, speed=${activeEntry.driver?.getSpeedMultiplier?.() || 1}x, skipInit=${isAppiumInstalled}, watchdog={enabled:${P('watchdog.enabled')}, maxIdle:${P('watchdog.maxIdleMinutes')}m, maxErr:${P('watchdog.maxConsecutiveErrors')}, maxRec:${P('watchdog.maxRecoveries')}}, ${getProcessMemDiag()}`;
            appendDeviceLog(deviceId, `${startMsg}\n`, activeEntry.activitySessionId);
            logInfoMsg(startMsg);

            // Watchdog idle timer
            watchdogTimer = setInterval(() => {
                if (!P('watchdog.enabled')) return;
                const entry = this.queue.find(x => x.id === deviceId && x.isRunning);
                if (!entry || entry.isPaused || !entry.driver) return;
                const maxIdleMin = Number(P('watchdog.maxIdleMinutes')) || 20;
                if (Date.now() - entry.lastActivityAt >= maxIdleMin * 60 * 1000) {
                    entry.idleKilledSession = true;
                    entry.lastCmdSummary = entry.driver.getLastCommandSummary?.(Date.now()) || 'none';
                    const diag = formatSessionDiag(entry, frequency, Number(P('watchdog.maxRecoveries')) || 0, Date.now(), { errType: 'idle_watchdog' });
                    entry.lastActivityAt = Date.now();
                    const idleMsg = `[Watchdog][IDLE_TIMEOUT] Quá ${maxIdleMin} phút không phản hồi → chủ động gọi deleteSession() để tự khôi phục | ${diag}`;
                    appendDeviceLog(deviceId, `${idleMsg}\n`, entry.activitySessionId);
                    logErrMsg(idleMsg);
                    ADBHelper.getRuntimeDiag(deviceId).then((rt) => {
                        const rtMsg = `[Watchdog][IDLE_TIMEOUT] Runtime (${deviceId}): adb=${rt.state}, gamePid=${rt.gamePid}, uia2Pid=${rt.uia2Pid}`;
                        logErrMsg(rtMsg);
                        appendDeviceLog(deviceId, `${rtMsg}\n`, entry.activitySessionId);
                    }).catch(() => {});
                    const appiumTail = readAppiumTailSafe(10);
                    if (appiumTail) logErrMsg(`[Watchdog][IDLE_TIMEOUT][appium.txt tail]\n${appiumTail}`);
                    entry.driver.finish().catch((finErr) => {
                        logErrMsg(`[Watchdog][IDLE_TIMEOUT] finish() lỗi (${deviceId}): ${finErr?.message || finErr}`);
                    });
                }
            }, 30000);
            if (typeof watchdogTimer.unref === 'function') {
                watchdogTimer.unref();
            }

            let abortedByWatchdog = false;
            const hasPlaylist = Array.isArray(params.playlist) && params.playlist.length > 0;
            let playlistIdx = 0;
            let stepLoopsDone = 0;
            let stepStartedAt = Date.now();

            for (let i = 0; i < frequency; i++) {
                const idx = this.queue.findIndex(x => x.id === deviceId);
                if (idx === -1 || !this.queue[idx].isRunning) break;
                const entry = this.queue[idx];

                if (entry.stopAfterLoop) break;
                await entry.driver.waitIfPaused();

                const postPauseIdx = this.queue.findIndex(x => x.id === deviceId);
                if (postPauseIdx === -1 || !this.queue[postPauseIdx].isRunning) break;
                if (entry.stopAfterLoop) break;
                if (entry.driver) entry.driver.accumulatedDelay = 0;

                let effectiveParams = params;
                let stepPrefix = '';
                if (hasPlaylist) {
                    const currentStepCfg = params.playlist[playlistIdx];
                    const exceededLoops = currentStepCfg.maxLoops > 0 && stepLoopsDone >= currentStepCfg.maxLoops;
                    const exceededTime = currentStepCfg.durationMinutes > 0 && Date.now() - stepStartedAt >= currentStepCfg.durationMinutes * 60 * 1000;
                    if (exceededLoops || exceededTime) {
                        if (params.playlist.length > 1) {
                            playlistIdx = (playlistIdx + 1) % params.playlist.length;
                            appendDeviceLog(deviceId, `[Playlist] Chuyển sang bước ${playlistIdx + 1}/${params.playlist.length}: ${params.playlist[playlistIdx].autoKey}\n`);
                        }
                        stepLoopsDone = 0;
                        stepStartedAt = Date.now();
                    }
                    const activeStep = params.playlist[playlistIdx];
                    effectiveParams = {
                        ...params,
                        gameOptions: {
                            ...(params.gameOptions || {}),
                            runAuto: activeStep.autoKey,
                        },
                    };
                    stepPrefix = `[Playlist ${playlistIdx + 1}/${params.playlist.length}: ${activeStep.autoKey}] `;
                }

                entry.loopIndex = i + 1;
                entry.lastActivityAt = Date.now();
                statusBus.updateStatus(deviceId, {
                    state: entry.stopAfterLoop ? 'stopping' : 'running',
                    loopIndex: i + 1,
                    frequency,
                    currentStep: `${stepPrefix}Đang chạy vòng ${i + 1}/${frequency}`,
                    lastActivityAt: entry.lastActivityAt,
                });

                appendDeviceLog(deviceId, `Run ${i + 1} times at ${moment().format('LTS')}\n`);

                try {
                    if (!entry.driver) {
                        throw new Error('Driver session unavailable (null)');
                    }
                    const tool = this.getAutoTool(effectiveParams.selectedGame);
                    const openGameFrequency = parseInt(effectiveParams.gameOptions.openGameFrequency, 10) || 50;
                    if (tool) await tool({ ...effectiveParams, index: i % openGameFrequency, loopIndex: i }, entry.driver);
                    if (hasPlaylist) stepLoopsDone++;
                    entry.consecutiveErrors = 0;
                    entry.idleKilledSession = false;
                    entry.lastActivityAt = Date.now();
                    const resetFrom = maybeResetRecoveryCount(entry, entry.lastActivityAt);
                    if (resetFrom > 0) {
                        const resetMsg = `[Watchdog] Chạy ổn định ≥ ${Math.round(WATCHDOG_STABLE_RESET_MS / 60000)} phút kể từ lần phục hồi cuối → reset bộ đếm phục hồi (${resetFrom} → 0) | ${formatSessionDiag(entry, frequency, Number(P('watchdog.maxRecoveries')) || 0)}`;
                        appendDeviceLog(deviceId, `${resetMsg}\n`, entry.activitySessionId);
                        logInfoMsg(resetMsg);
                    }
                } catch (err) {
                    const maxErrors = Number(P('watchdog.maxConsecutiveErrors')) || 3;
                    const maxRecoveries = Number(P('watchdog.maxRecoveries')) || 0;
                    const sessionLost = isSessionLostError(err) || !entry.driver;
                    const errType = classifySessionError(err, {
                        idleKilled: entry.idleKilledSession,
                        driverMissing: !entry.driver,
                    });
                    entry.consecutiveErrors++;
                    if (entry.driver && typeof entry.driver.getLastCommandSummary === 'function') {
                        entry.lastCmdSummary = entry.driver.getLastCommandSummary(Date.now());
                    }
                    const stackHint = firstStackLine(err);
                    const runtime = (sessionLost || entry.consecutiveErrors >= Math.max(1, maxErrors - 1))
                        ? await ADBHelper.getRuntimeDiag(deviceId)
                        : null;
                    const diag = formatSessionDiag(entry, frequency, maxRecoveries, Date.now(), { runtime, errType });
                    const errText = err && err.message ? err.message : String(err);

                    logErrMsg(`autoTool error (${deviceId}) [${errType}]: ${errText} | ${diag}${stackHint ? ` | ${stackHint}` : ''}`);
                    appendDeviceLog(deviceId, `[Lỗi vòng ${i + 1}][${errType}] ${errText} | ${diag}\n`, entry.activitySessionId);

                    const stillActive = this.queue.some(x => x.id === deviceId && x.isRunning);
                    if (!stillActive) break;

                    const shouldRecover = P('watchdog.enabled') && (sessionLost || entry.consecutiveErrors >= maxErrors);

                    if (shouldRecover) {
                        const tailAtDrop = readAppiumTailSafe(12);
                        if (tailAtDrop) {
                            logErrMsg(`[Watchdog][APPIUM_TAIL] (${deviceId})\n${tailAtDrop}`);
                        }
                        let attemptInLoop = 0;
                        let recovered = false;

                        while (this.queue.some(x => x.id === deviceId && x.isRunning)) {
                            if (maxRecoveries > 0 && entry.recoveryCount >= maxRecoveries) {
                                abortedByWatchdog = true;
                                const abortMsg = `[Watchdog][ABORT] Đã đạt giới hạn ${maxRecoveries} lần tự khôi phục, dừng phiên | ${formatSessionDiag(entry, frequency, maxRecoveries, Date.now(), { runtime, errType })}`;
                                appendDeviceLog(deviceId, `${abortMsg}\n`, entry.activitySessionId);
                                logErrMsg(abortMsg);
                                sendAlert('watchdogFailed', {
                                    deviceId,
                                    title: 'Watchdog đạt giới hạn phục hồi',
                                    message: `Đã thử ${maxRecoveries} lần (${errType}): ${errText}`,
                                }).catch(() => {});
                                break;
                            }

                            attemptInLoop++;
                            entry.recoveryCount++;
                            entry.totalRecoveries = (entry.totalRecoveries || 0) + 1;
                            entry.consecutiveErrors = 0;
                            stats.recordRestart('watchdog');
                            const recoverStartAt = Date.now();
                            const oldSession = getShortSessionId(entry);

                            statusBus.updateStatus(deviceId, {
                                state: 'recovering',
                                currentStep: `Watchdog đang khôi phục (lần ${entry.recoveryCount})...`,
                                recoveryCount: entry.recoveryCount,
                            });
                            const startRecMsg = `[Watchdog][RECOVER_START] Bắt đầu khôi phục lần ${entry.recoveryCount}/${maxRecoveries > 0 ? maxRecoveries : '∞'} (lần thử=${attemptInLoop}, loại=${errType}, oldSession=${oldSession}, adb=${runtime?.state || '?'}, gamePid=${runtime?.gamePid || '?'}, uia2Pid=${runtime?.uia2Pid || '?'}, lastCmd="${entry.lastCmdSummary || 'none'}")`;
                            appendDeviceLog(deviceId, `${startRecMsg}\n`, entry.activitySessionId);
                            logErrMsg(startRecMsg);

                            if (entry.driver) {
                                try {
                                    await entry.driver.finish();
                                } catch (finErr) {
                                    if (!isSessionLostError(finErr)) {
                                        logErrMsg(`[Watchdog] finish() session cũ (${oldSession}) lỗi: ${finErr?.message || finErr}`);
                                    }
                                }
                                entry.driver = null;
                                entry.sessionId = null;
                            }

                            const backoffMs = getRecoveryBackoffMs(attemptInLoop);
                            const awake = await sleepInterruptible(this, deviceId, backoffMs);
                            if (!awake) break;

                            const preConnRt = await ADBHelper.getRuntimeDiag(deviceId);
                            appendDeviceLog(deviceId, `[Watchdog] Thử kết nối lại Appium (lần ${entry.recoveryCount}, chờ=${backoffMs}ms, adb=${preConnRt.state}, gamePid=${preConnRt.gamePid}, uia2Pid=${preConnRt.uia2Pid})...\n`, entry.activitySessionId);

                            try {
                                const connStartAt = Date.now();
                                const newDriver = await connectAppium(capabilities);
                                const connectMs = Date.now() - connStartAt;
                                if (!this.queue.some(x => x.id === deviceId && x.isRunning)) {
                                    try { await newDriver.finish(); } catch (_) {}
                                    break;
                                }
                                this.attachDriverHooks(entry, newDriver, deviceId);
                                entry.driver = newDriver;
                                entry.sessionId = newDriver?.driver?.sessionId || null;
                                entry.idleKilledSession = false;
                                entry.lastActivityAt = Date.now();
                                entry.lastRecoveryAt = Date.now();

                                let openGameStatus = 'skipped';
                                if (params.selectedGame === 'sky-garden') {
                                    try {
                                        await require('../games/sky-garden/core').openGame(newDriver);
                                        openGameStatus = 'ok';
                                    } catch (openErr) {
                                        const openLost = isSessionLostError(openErr);
                                        const openMsg = `[Watchdog][OPEN_GAME_${openLost ? 'SESSION_LOST' : 'WARN'}] (${deviceId}) ${openErr?.message || openErr} | ${formatSessionDiag(entry, frequency, maxRecoveries, Date.now(), { runtime: preConnRt })}`;
                                        logErrMsg(openMsg);
                                        appendDeviceLog(deviceId, `${openMsg}\n`, entry.activitySessionId);
                                        if (openLost) {
                                            entry.lastCmdSummary = newDriver.getLastCommandSummary?.(Date.now()) || entry.lastCmdSummary;
                                            try { await entry.driver.finish(); } catch (_) {}
                                            entry.driver = null;
                                            entry.sessionId = null;
                                            continue;
                                        }
                                        openGameStatus = 'warn';
                                    }
                                }

                                const totalRecoverMs = Date.now() - recoverStartAt;
                                const okMsg = `[Watchdog][RECOVER_OK] Khôi phục lần ${entry.recoveryCount} (${oldSession} → ${getShortSessionId(entry)}, connect=${connectMs}ms, openGame=${openGameStatus}, tổng=${totalRecoverMs}ms, adb=${preConnRt.state}, gamePid=${preConnRt.gamePid}, uia2Pid=${preConnRt.uia2Pid})`;
                                appendDeviceLog(deviceId, `${okMsg}\n`, entry.activitySessionId);
                                logInfoMsg(okMsg);
                                statusBus.updateStatus(deviceId, {
                                    state: entry.stopAfterLoop ? 'stopping' : 'running',
                                    currentStep: `Đã khôi phục (lần ${entry.recoveryCount})`,
                                    recoveryCount: entry.recoveryCount,
                                });
                                sendAlert('watchdogRecovered', {
                                    deviceId,
                                    title: 'Watchdog khôi phục thành công',
                                    message: `Đã kết nối lại (${oldSession} → ${getShortSessionId(entry)}, lần ${entry.recoveryCount}, ${totalRecoverMs}ms).`,
                                }).catch(() => {});
                                recovered = true;
                                break;
                            } catch (recErr) {
                                const postFailRt = await ADBHelper.getRuntimeDiag(deviceId);
                                const failMsg = `[Watchdog][RECOVER_FAIL] Kết nối lại thất bại (lần ${entry.recoveryCount}, adb=${postFailRt.state}, gamePid=${postFailRt.gamePid}, uia2Pid=${postFailRt.uia2Pid}): ${recErr?.message || recErr} | ${formatSessionDiag(entry, frequency, maxRecoveries, Date.now(), { runtime: postFailRt })}`;
                                logErrMsg(failMsg);
                                appendDeviceLog(deviceId, `${failMsg}\n`, entry.activitySessionId);
                                sendAlert('watchdogFailed', {
                                    deviceId,
                                    title: 'Watchdog kết nối lại thất bại',
                                    message: `[adb=${postFailRt.state}, uia2=${postFailRt.uia2Pid}] ${recErr?.message || String(recErr)}`,
                                }).catch(() => {});
                            }
                        }

                        if (abortedByWatchdog || !recovered) {
                            break;
                        }
                    }
                }

                // Stop recording
                try {
                    if (entry.driver) {
                        await entry.driver.stopRecordingScreen(i % 2);
                    }
                    completedIterations = i + 1;
                    stats.recordLoop(deviceId);
                    appendDeviceLog(deviceId, `Finished run ${i + 1} at ${moment().format('LTS')}\n`);
                } catch (err) {
                    logErrMsg(`stopRecordingScreen error: ${err}`);
                }

                if (entry.stopAfterLoop) {
                    appendDeviceLog(deviceId, `[Dừng mềm] Đã dừng sau khi hoàn tất vòng ${i + 1}.\n`);
                    break;
                }
            }

            if (abortedByWatchdog) {
                finalStatus = 'error';
            }

            if (this.queue.some(x => x.id === deviceId && x.isRunning)) {
                appendDeviceLog(deviceId, `Finish at ${moment().format('LTS')}\n`, initialEntry.activitySessionId);
                if (!abortedByWatchdog && !initialEntry.stopAfterLoop && completedIterations >= frequency) {
                    sendAlert('runFinished', {
                        deviceId,
                        title: 'Hoàn thành Auto',
                        message: `Đã hoàn tất ${completedIterations}/${frequency} vòng.`,
                    }).catch(() => {});
                }
            }
        } catch (err) {
            finalStatus = 'error';
            logErrMsg(`Runner error for ${deviceId}: ${err}`);
            appendDeviceLog(deviceId, `[Lỗi phiên chạy] ${err.message || err}\n`, initialEntry.activitySessionId);
        } finally {
            if (watchdogTimer) {
                clearInterval(watchdogTimer);
                watchdogTimer = null;
            }
            const endIdx = this.queue.findIndex(x => x.id === deviceId);
            if (!initialEntry.activityClosed) {
                initialEntry.activityClosed = true;
                const resolvedStatus = endIdx === -1
                    ? 'stopped'
                    : (initialEntry.stopAfterLoop && finalStatus === 'finished' ? 'stopped' : finalStatus);
                try {
                    activityLog.finishSession(deviceId, {
                        sessionId: initialEntry.activitySessionId,
                        status: resolvedStatus,
                        loopsCompleted: completedIterations,
                    });
                } catch (e) {
                    logErrMsg(`Error finishing activity log for ${deviceId}: ${e}`);
                }
            }
            if (endIdx !== -1) {
                const { driver } = this.queue[endIdx];
                if (driver) {
                    try {
                        await driver.finish();
                    } catch (e) {
                        logErrMsg(`Error finishing driver for ${deviceId}: ${e}`);
                    }
                }
                this.queue.splice(endIdx, 1);
                checkOcrRequirement(this.queue);
                try {
                    const remaining = getDeviceData().filter(x => x.device !== deviceId);
                    writeDeviceData(remaining);
                } catch (e) {
                    logErrMsg(`Error cleaning device data for ${deviceId}: ${e}`);
                }
            }
            const summaryMsg = `[Kết thúc phiên] (${deviceId}) status=${finalStatus}, loops=${completedIterations}/${frequency}, uptime=${initialEntry.startedAt ? ((Date.now() - initialEntry.startedAt) / 60000).toFixed(1) : '0.0'}m, totalRecoveries=${initialEntry.totalRecoveries || 0}, recoveryCounter=${initialEntry.recoveryCount}, bướcCuối="${initialEntry.lastStep || '?'}"`;
            logInfoMsg(summaryMsg);
            if (finalStatus === 'error') {
                logErrMsg(summaryMsg);
            }
            statusBus.removeStatus(deviceId);
            tradeCoordinator.unregisterDevice(deviceId);
        }
        return this;
    }

    async kill(deviceId) {
        tradeCoordinator.unregisterDevice(deviceId);
        const idx = this.queue.findIndex(x => x.id === deviceId);
        if (idx !== -1) {
            const [entry] = this.queue.splice(idx, 1);
            entry.isRunning = false;
            if (!entry.activityClosed) {
                appendDeviceLog(
                    deviceId,
                    `[Dừng thủ công] Người dùng đã bấm Stop lúc ${moment().format('LTS')}\n`,
                    entry.activitySessionId
                );
                entry.activityClosed = true;
                try {
                    activityLog.finishSession(deviceId, {
                        sessionId: entry.activitySessionId,
                        status: 'stopped',
                        loopsCompleted: entry.loopIndex || 0,
                    });
                } catch (e) {
                    logErrMsg(`Error closing activity log on kill for ${deviceId}: ${e}`);
                }
            }
            if (entry.driver) {
                try {
                    await entry.driver.finish();
                } catch (e) {
                    logErrMsg(`Error finishing driver on kill for ${deviceId}: ${e}`);
                }
            }
            checkOcrRequirement(this.queue);
        }
        statusBus.removeStatus(deviceId);
        return this;
    }

    async killAll(listDeviceId) {
        for (const id of listDeviceId) {
            await this.kill(id);
        }
        return this;
    }
}

module.exports = {
    Runner,
    isSessionLostError,
    classifySessionError,
    maybeResetRecoveryCount,
    getRecoveryBackoffMs,
    formatSessionDiag,
    WATCHDOG_STABLE_RESET_MS,
};
