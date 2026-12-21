const assert = require('assert')
const fs = require('fs')
const os = require('os')
const path = require('path')
const { execFileSync } = require('child_process')
const crypto = require('crypto')

const {
    buildWindowsUpdateBat,
    buildUnixUpdateSh,
    REQUIRED_CORE_FILES,
    EXCLUDED_DIRS,
    EXCLUDED_FILES,
    MIRROR_CLEAN_SUBDIRS,
} = require('../server/src/api/updateApp')

function writeFile(filePath, content) {
    fs.mkdirSync(path.dirname(filePath), { recursive: true })
    fs.writeFileSync(filePath, content, 'utf8')
}

function sha256(content) {
    return crypto.createHash('sha256').update(content).digest('hex').toUpperCase()
}

console.log('=== Test UpdateApp ===')

// 1. Static script contract checks (including tricky path with spaces, apostrophe, %)
const trickyRoot = "C:\\My Tools\\Auto's 100%\\app"
const winBat = buildWindowsUpdateBat(trickyRoot)
const unixSh = buildUnixUpdateSh('/opt/auto kvtm/app')

assert.ok(winBat.includes("Auto''s 100%%"), 'Windows bat must escape apostrophe and % in $root')
assert.ok(winBat.includes('base-path=/wd/hub'), 'Windows bat must target Appium --base-path=/wd/hub')
assert.ok(winBat.includes('config[/\\\\]webpack\\.config\\.js'), 'Windows bat must target repo webpack config')
assert.ok(!winBat.includes("-match 'appium|webpack'"), 'Windows bat must not kill unrelated webpack/appium processes')
assert.ok(!winBat.includes("''package-lock.json''"), 'Windows bat must not double single-quotes in double-quoted PS command')
assert.ok(!winBat.includes("''update.zip''"), 'Windows bat must not double single-quotes around update.zip')
assert.ok(!winBat.includes("''update_temp''"), 'Windows bat must not double single-quotes around update_temp')
assert.ok(!winBat.includes('%errorlevel% GEQ 8'), 'Windows bat must use dynamic `if errorlevel 8` instead of parse-time %errorlevel%')
assert.ok(winBat.includes('if errorlevel 8 goto ROLLBACK'), 'Windows bat must rollback on robocopy >= 8')
assert.ok(winBat.includes('start "" "%CD%\\exec\\windows.bat"'), 'Windows bat must restart exec\\windows.bat cleanly')
assert.ok(winBat.includes('log\\update.log'), 'Windows bat must log to log\\update.log')
assert.ok(winBat.includes('package-lock.json'), 'Windows bat must check package-lock.json hash')

for (const f of REQUIRED_CORE_FILES) {
    const winRel = f.replace(/\//g, '\\')
    assert.ok(winBat.includes(winRel), `Windows bat missing core check: ${winRel}`)
    assert.ok(unixSh.includes(f), `Unix sh missing core check: ${f}`)
}
for (const d of EXCLUDED_DIRS) {
    assert.ok(winBat.includes(`"${d}"`), `Windows bat missing /XD "${d}"`)
    assert.ok(unixSh.includes(`--exclude='${d}'`), `Unix sh missing --exclude='${d}'`)
}
for (const f of EXCLUDED_FILES) {
    assert.ok(winBat.includes(`"${f}"`), `Windows bat missing /XF "${f}"`)
    assert.ok(unixSh.includes(`--exclude='${f}'`), `Unix sh missing --exclude='${f}'`)
}
for (const sub of MIRROR_CLEAN_SUBDIRS) {
    const winRel = sub.replace(/\//g, '\\')
    assert.ok(winBat.includes(`"${winRel}" /MIR`), `Windows bat missing /MIR for ${winRel}`)
    assert.ok(!sub.includes('auto'), `MIRROR_CLEAN_SUBDIRS must never include auto/: ${sub}`)
    assert.ok(!sub.includes('item/') && sub !== 'server/src/games/sky-garden/item', `MIRROR_CLEAN_SUBDIRS must never include item/: ${sub}`)
}
assert.ok(unixSh.includes('base-path=/wd/hub'), 'Unix sh must target Appium --base-path=/wd/hub')
assert.ok(unixSh.includes('config/webpack.config.js'), 'Unix sh must target repo webpack config')
assert.ok(unixSh.includes('rollback()'), 'Unix sh must define rollback()')
console.log('  [PASS] U1 Static script contracts & escaping')

// 2. Real cmd.exe smoke tests on Windows (temp dir with spaces)
if (process.platform === 'win32') {
    const tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), 'kvtm update test '))
    const srcZipDir = path.join(tmpBase, 'zip_src', 'Auto-kvtm-main')
    const zipPath = path.join(tmpBase, 'update.zip')
    try {
        // Build live fake project tree
        writeFile(path.join(tmpBase, 'package.json'), '{"name":"old"}')
        writeFile(path.join(tmpBase, 'package-lock.json'), '{"lock":"v1"}')
        writeFile(path.join(tmpBase, 'data', 'profiles.json'), '{"user":"keep"}')
        writeFile(path.join(tmpBase, 'data', 'changelog.json'), '["old"]')
        writeFile(path.join(tmpBase, 'exec', '.env'), 'IS_BUILDED=TRUE\nCUSTOM=1\n')
        writeFile(path.join(tmpBase, 'exec', 'windows.bat'), '@echo off\n')
        writeFile(path.join(tmpBase, 'server', 'src', 'main.js'), 'old main')
        writeFile(path.join(tmpBase, 'server', 'src', 'router.js'), 'old router')
        writeFile(path.join(tmpBase, 'server', 'src', 'services', 'data.js'), 'old data')
        writeFile(path.join(tmpBase, 'server', 'src', 'api', 'updateApp.js'), 'old updater')
        writeFile(path.join(tmpBase, 'server', 'src', 'api', 'stale_old_api.js'), 'should be pruned')
        writeFile(path.join(tmpBase, 'server', 'src', 'games', 'sky-garden', 'core.js'), 'old core')
        writeFile(path.join(tmpBase, 'server', 'src', 'games', 'sky-garden', 'auto', 'my_custom.js'), 'keep user auto')
        writeFile(path.join(tmpBase, 'server', 'src', 'games', 'sky-garden', 'item', 'my_item.png'), 'keep item')
        writeFile(path.join(tmpBase, 'server', 'src', 'games', 'sky-garden', 'item_1000', 'old.png'), 'remove item_1000')
        writeFile(path.join(tmpBase, 'server', 'src', 'games', 'sky-garden', 'icons_prod', 'obsolete.png'), 'prune icon')
        writeFile(path.join(tmpBase, 'client', 'src', 'App.jsx'), 'old app')

        // Build upstream zip contents
        writeFile(path.join(srcZipDir, 'package.json'), '{"name":"new"}')
        writeFile(path.join(srcZipDir, 'package-lock.json'), '{"lock":"v2"}')
        writeFile(path.join(srcZipDir, 'data', 'profiles.json'), '{"user":"SHOULD_NOT_OVERWRITE"}')
        writeFile(path.join(srcZipDir, 'data', 'changelog.json'), '["new"]')
        writeFile(path.join(srcZipDir, 'exec', '.env'), 'IS_BUILDED=FALSE\n')
        writeFile(path.join(srcZipDir, 'exec', 'windows.bat'), '@echo off\nREM new\n')
        writeFile(path.join(srcZipDir, 'server', 'src', 'main.js'), 'new main')
        writeFile(path.join(srcZipDir, 'server', 'src', 'router.js'), 'new router')
        writeFile(path.join(srcZipDir, 'server', 'src', 'services', 'data.js'), 'new data')
        writeFile(path.join(srcZipDir, 'server', 'src', 'api', 'updateApp.js'), 'new updater')
        writeFile(path.join(srcZipDir, 'server', 'src', 'games', 'sky-garden', 'core.js'), 'new core')
        writeFile(path.join(srcZipDir, 'server', 'src', 'games', 'sky-garden', 'icons_prod', 'fresh.png'), 'new icon')
        writeFile(path.join(srcZipDir, 'client', 'src', 'App.jsx'), 'new app')

        // Zip it using PowerShell Compress-Archive
        execFileSync('powershell', [
            '-NoProfile',
            '-Command',
            `Compress-Archive -Path '${path.join(tmpBase, 'zip_src', 'Auto-kvtm-main')}' -DestinationPath '${zipPath}' -Force`,
        ])

        // Extract exact lines from generated bat (steps 2, 3, 4 + lock hash check) without killing processes / downloading / restarting
        const generated = buildWindowsUpdateBat(tmpBase)
        const lines = generated.split('\r\n')
        const lockBeforeLine = lines.find((l) => l.includes('set "LOCK_BEFORE=%%H"'))
        const expandLine = lines.find((l) => l.includes('Expand-Archive'))
        const step3Idx = lines.findIndex((l) => l.startsWith('echo [3/6]'))
        const step4EndIdx = lines.findIndex((l) => l.startsWith('set "LOCK_AFTER="'))
        const lockAfterLine = lines.find((l) => l.includes('set "LOCK_AFTER=%%H"'))
        const rollbackStartIdx = lines.findIndex((l) => l === ':ROLLBACK')
        const rollbackEndIdx = lines.findIndex((l, i) => i > rollbackStartIdx && l === 'pause')

        assert.ok(lockBeforeLine && expandLine && step3Idx >= 0 && step4EndIdx > step3Idx && lockAfterLine)

        const syncBat = [
            '@echo off',
            'cd /d "%~dp0"',
            'if not exist "log" mkdir "log"',
            'set "LOG_FILE=log\\update.log"',
            'echo test > "%LOG_FILE%"',
            'set "LOCK_BEFORE="',
            lockBeforeLine,
            expandLine,
            'if %errorlevel% neq 0 exit /b 2',
            ...lines.slice(step3Idx, step4EndIdx),
            'set "LOCK_AFTER="',
            lockAfterLine,
            'echo BEFORE=%LOCK_BEFORE%> result.txt',
            'echo AFTER=%LOCK_AFTER%>> result.txt',
            'exit /b 0',
            ':BACKUP_FAIL',
            'exit /b 3',
            ':ROLLBACK',
            'exit /b 4',
        ].join('\r\n')
        const syncBatPath = path.join(tmpBase, 'run_sync.bat')
        fs.writeFileSync(syncBatPath, syncBat, 'utf8')

        execFileSync('cmd.exe', ['/c', syncBatPath], { cwd: tmpBase })

        const resText = fs.readFileSync(path.join(tmpBase, 'result.txt'), 'utf8')
        assert.ok(resText.includes(`BEFORE=${sha256('{"lock":"v1"}')}`), `LOCK_BEFORE mismatch: ${resText}`)
        assert.ok(resText.includes(`AFTER=${sha256('{"lock":"v2"}')}`), `LOCK_AFTER mismatch: ${resText}`)

        // Personal files preserved
        assert.strictEqual(fs.readFileSync(path.join(tmpBase, 'data', 'profiles.json'), 'utf8'), '{"user":"keep"}')
        assert.strictEqual(fs.readFileSync(path.join(tmpBase, 'exec', '.env'), 'utf8'), 'IS_BUILDED=TRUE\nCUSTOM=1\n')
        assert.strictEqual(fs.readFileSync(path.join(tmpBase, 'server', 'src', 'games', 'sky-garden', 'auto', 'my_custom.js'), 'utf8'), 'keep user auto')
        assert.strictEqual(fs.readFileSync(path.join(tmpBase, 'server', 'src', 'games', 'sky-garden', 'item', 'my_item.png'), 'utf8'), 'keep item')

        // Upstream updated
        assert.strictEqual(fs.readFileSync(path.join(tmpBase, 'server', 'src', 'main.js'), 'utf8'), 'new main')
        assert.strictEqual(fs.readFileSync(path.join(tmpBase, 'data', 'changelog.json'), 'utf8'), '["new"]')
        assert.strictEqual(fs.readFileSync(path.join(tmpBase, 'server', 'src', 'games', 'sky-garden', 'icons_prod', 'fresh.png'), 'utf8'), 'new icon')

        // Stale files cleaned
        assert.ok(!fs.existsSync(path.join(tmpBase, 'server', 'src', 'api', 'stale_old_api.js')), 'stale_old_api.js must be pruned by /MIR')
        assert.ok(!fs.existsSync(path.join(tmpBase, 'server', 'src', 'games', 'sky-garden', 'icons_prod', 'obsolete.png')), 'obsolete.png must be pruned by /MIR')
        assert.ok(!fs.existsSync(path.join(tmpBase, 'server', 'src', 'games', 'sky-garden', 'item_1000')), 'item_1000 must be removed')

        // Backup contains old files, verify rollback restores them cleanly
        const rbBat = [
            '@echo off',
            'cd /d "%~dp0"',
            'set "LOG_FILE=log\\update.log"',
            ...lines.slice(rollbackStartIdx + 1, rollbackEndIdx),
            'exit /b 0',
        ].join('\r\n')
        const rbBatPath = path.join(tmpBase, 'run_rb.bat')
        fs.writeFileSync(rbBatPath, rbBat, 'utf8')
        execFileSync('cmd.exe', ['/c', rbBatPath], { cwd: tmpBase })

        assert.strictEqual(fs.readFileSync(path.join(tmpBase, 'server', 'src', 'main.js'), 'utf8'), 'old main')
        assert.strictEqual(fs.readFileSync(path.join(tmpBase, 'server', 'src', 'api', 'stale_old_api.js'), 'utf8'), 'should be pruned')
        assert.strictEqual(fs.readFileSync(path.join(tmpBase, 'package-lock.json'), 'utf8'), '{"lock":"v1"}')
        assert.strictEqual(fs.readFileSync(path.join(tmpBase, 'exec', '.env'), 'utf8'), 'IS_BUILDED=TRUE\nCUSTOM=1\n')
        console.log('  [PASS] U2 Windows cmd.exe Expand-Archive, SHA256 lock check, robocopy sync, /MIR clean, item_1000 prune & rollback')
    } finally {
        fs.rmSync(tmpBase, { recursive: true, force: true })
    }
} else {
    console.log('  [SKIP] U2 (not Windows)')
}

console.log('=== All UpdateApp checks passed ===')
