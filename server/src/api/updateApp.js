const { exec, spawn } = require('child_process')
const crypto = require('crypto')
const path = require('path')
const fs = require('fs')

const REPO_ZIP_URL = 'https://github.com/Serious06123/Auto-kvtm/archive/refs/heads/main.zip'

const REQUIRED_CORE_FILES = [
    'package.json',
    'server/src/main.js',
    'server/src/router.js',
    'server/src/services/data.js',
    'server/src/games/sky-garden/core.js',
    'server/src/api/updateApp.js',
    'exec/windows.bat',
]

const EXCLUDED_DIRS = [
    'node_modules',
    'dist',
    '.git',
    '.venv',
    'python_portable',
    'jdk_portable',
    'ai_server',
    'build_temp',
    'data_kho',
    'log',
    'bin',
    'update_temp',
    'update_backup',
    'screen',
    'item_backup_1000',
    '__pycache__',
]

const EXCLUDED_FILES = [
    'auto_user.json',
    'custom_categories.json',
    'custom_const.json',
    'params_user.json',
    'profiles.json',
    'notify_user.json',
    'scheduler.json',
    'stats.json',
    'feedback_config.json',
    'activity_logs.json',
    '.env',
    'ocr_server.log',
    'update.bat',
    'update.sh',
    'update.zip',
]

// Safe subtrees where removed upstream files should be pruned (never includes auto/, item/, data/, exec/)
const MIRROR_CLEAN_SUBDIRS = [
    'client/src',
    'server/src/api',
    'server/src/engine',
    'server/src/services',
    'server/src/helper',
    'server/src/utils',
    'server/src/games/sky-garden/icons_prod',
    'server/src/games/sky-garden/icons',
    'server/src/games/sky-garden/icons_bando',
    'server/src/games/sky-garden/icons_ui',
]

function sha256File(filePath) {
    try {
        if (!fs.existsSync(filePath)) return ''
        return crypto.createHash('sha256').update(fs.readFileSync(filePath)).digest('hex')
    } catch (_) {
        return ''
    }
}

function escapePsSingleQuoted(str) {
    return String(str || '').replace(/'/g, "''")
}

function escapeBatchValue(str) {
    return String(str || '').replace(/%/g, '%%')
}

function execAsync(cmd, options = {}) {
    return new Promise((resolve, reject) => {
        exec(cmd, options, (err, stdout, stderr) => {
            if (err) {
                err.stdout = stdout
                err.stderr = stderr
                return reject(err)
            }
            resolve({ stdout: String(stdout || ''), stderr: String(stderr || '') })
        })
    })
}

function buildWindowsUpdateBat(projectRoot, options = {}) {
    const zipUrl = escapeBatchValue(escapePsSingleQuoted(options.zipUrl || REPO_ZIP_URL))
    const rootEsc = escapeBatchValue(escapePsSingleQuoted(projectRoot))
    const xdArgs = EXCLUDED_DIRS.map((d) => `"${d}"`).join(' ')
    const xfArgs = EXCLUDED_FILES.map((f) => `"${f}"`).join(' ')
    const coreChecks = REQUIRED_CORE_FILES.map((rel) => {
        const winRel = rel.replace(/\//g, '\\')
        return `if not exist "update_temp\\Auto-kvtm-main\\${winRel}" (\r\n    echo [LOI] Ban tai ve thieu file loi: ${winRel} >> "%LOG_FILE%"\r\n    echo [LOI] Ban tai ve thieu file loi: ${winRel}\r\n    pause\r\n    exit /b 1\r\n)`
    }).join('\r\n')
    const postCopyChecks = REQUIRED_CORE_FILES.map((rel) => {
        const winRel = rel.replace(/\//g, '\\')
        return `if not exist "${winRel}" (\r\n    echo [LOI] Thieu file loi sau khi copy: ${winRel} >> "%LOG_FILE%"\r\n    goto ROLLBACK\r\n)`
    }).join('\r\n')
    const mirrorSteps = MIRROR_CLEAN_SUBDIRS.map((rel) => {
        const winRel = rel.replace(/\//g, '\\')
        return `if exist "update_temp\\Auto-kvtm-main\\${winRel}" robocopy "update_temp\\Auto-kvtm-main\\${winRel}" "${winRel}" /MIR /NFL /NDL /NJH /NJS /NP /R:2 /W:1 >> "%LOG_FILE%"\r\nif errorlevel 8 goto ROLLBACK`
    }).join('\r\n')

    return [
        '@echo off',
        'cd /d "%~dp0"',
        'if not exist "log" mkdir "log"',
        'set "LOG_FILE=log\\update.log"',
        'echo ===== Update started %DATE% %TIME% ===== > "%LOG_FILE%"',
        '',
        'echo [0/6] Dang dung sach tien trinh cu (Server / Appium / Webpack)...',
        'timeout /t 2 /nobreak >nul',
        `powershell -NoProfile -ExecutionPolicy Bypass -Command "$root='${rootEsc}'; Get-CimInstance Win32_Process | Where-Object { $_.Name -eq 'node.exe' -and $_.CommandLine -and ($_.CommandLine -like ('*' + $root + '*') -or $_.CommandLine -match 'base-path=/wd/hub' -or $_.CommandLine -match 'config[/\\\\]webpack\\.config\\.js') } | ForEach-Object { try { Stop-Process -Id $_.ProcessId -Force -ErrorAction Stop; Write-Output ('Killed PID ' + $_.ProcessId + ': ' + $_.Name) } catch {} }" >> "%LOG_FILE%" 2>&1`,
        'timeout /t 2 /nobreak >nul',
        '',
        'set "LOCK_BEFORE="',
        'if exist "package-lock.json" for /f "usebackq delims=" %%H in (`powershell -NoProfile -Command "$h = Get-FileHash -Algorithm SHA256 -Path \'package-lock.json\'; $h.Hash"`) do set "LOCK_BEFORE=%%H"',
        '',
        'echo [1/6] Dang tai ban cap nhat moi nhat tu GitHub...',
        'if exist "update.zip" del /f /q "update.zip"',
        'if exist "update_temp" rmdir /s /q "update_temp"',
        `powershell -NoProfile -ExecutionPolicy Bypass -Command "[Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12; Invoke-WebRequest -Uri '${zipUrl}' -OutFile 'update.zip' -TimeoutSec 120" >> "%LOG_FILE%" 2>&1`,
        'if %errorlevel% neq 0 (',
        '    echo [LOI] Khong the tai ban cap nhat. Vui long kiem tra mang! >> "%LOG_FILE%"',
        '    echo [LOI] Khong the tai ban cap nhat. Vui long kiem tra mang!',
        '    pause',
        '    exit /b 1',
        ')',
        'if not exist "update.zip" (',
        '    echo [LOI] Khong thay file update.zip! >> "%LOG_FILE%"',
        '    echo [LOI] Khong thay file update.zip!',
        '    pause',
        '    exit /b 1',
        ')',
        '',
        'echo [2/6] Dang giai nen va kiem tra file loi...',
        'powershell -NoProfile -ExecutionPolicy Bypass -Command "Expand-Archive -Path \'update.zip\' -DestinationPath \'update_temp\' -Force" >> "%LOG_FILE%" 2>&1',
        'if %errorlevel% neq 0 (',
        '    echo [LOI] Giai nen that bai! >> "%LOG_FILE%"',
        '    echo [LOI] Giai nen that bai!',
        '    pause',
        '    exit /b 1',
        ')',
        coreChecks,
        '',
        'echo [3/6] Dang sao luu ban cu sang update_backup...',
        'if exist "update_backup" rmdir /s /q "update_backup"',
        'mkdir "update_backup" 2>nul',
        'if exist "server" robocopy "server" "update_backup\\server" /E /XD screen item_backup_1000 __pycache__ /NFL /NDL /NJH /NJS /NP /R:2 /W:1 >> "%LOG_FILE%"',
        'if errorlevel 8 goto BACKUP_FAIL',
        'if exist "client" robocopy "client" "update_backup\\client" /E /NFL /NDL /NJH /NJS /NP /R:2 /W:1 >> "%LOG_FILE%"',
        'if errorlevel 8 goto BACKUP_FAIL',
        'if exist "data" robocopy "data" "update_backup\\data" /E /NFL /NDL /NJH /NJS /NP /R:2 /W:1 >> "%LOG_FILE%"',
        'if errorlevel 8 goto BACKUP_FAIL',
        'if exist "exec" robocopy "exec" "update_backup\\exec" /E /XF .env /NFL /NDL /NJH /NJS /NP /R:2 /W:1 >> "%LOG_FILE%"',
        'if errorlevel 8 goto BACKUP_FAIL',
        'if exist "package.json" copy /y "package.json" "update_backup\\package.json" >nul',
        'if exist "package-lock.json" copy /y "package-lock.json" "update_backup\\package-lock.json" >nul',
        '',
        'echo [4/6] Dang dong bo code moi (giu nguyen du lieu ca nhan)...',
        `robocopy "update_temp\\Auto-kvtm-main" "." /E /XD ${xdArgs} /XF ${xfArgs} /NFL /NDL /NJH /NJS /NP /R:3 /W:2 >> "%LOG_FILE%"`,
        'if errorlevel 8 goto ROLLBACK',
        mirrorSteps,
        'if not exist "update_temp\\Auto-kvtm-main\\server\\src\\games\\sky-garden\\item_1000" if exist "server\\src\\games\\sky-garden\\item_1000" rmdir /s /q "server\\src\\games\\sky-garden\\item_1000"',
        postCopyChecks,
        '',
        'set "LOCK_AFTER="',
        'if exist "package-lock.json" for /f "usebackq delims=" %%H in (`powershell -NoProfile -Command "$h = Get-FileHash -Algorithm SHA256 -Path \'package-lock.json\'; $h.Hash"`) do set "LOCK_AFTER=%%H"',
        'if not exist "node_modules" goto NEED_INSTALL',
        'if not "%LOCK_BEFORE%"=="%LOCK_AFTER%" goto NEED_INSTALL',
        'goto SKIP_INSTALL',
        '',
        ':NEED_INSTALL',
        'echo [5/6] package-lock.json thay doi -> Dang chay npm install...',
        'call npm install --no-audit --no-fund >> "%LOG_FILE%" 2>&1',
        'if %errorlevel% neq 0 goto ROLLBACK',
        '',
        ':SKIP_INSTALL',
        'echo [6/6] Dang bien dich ma nguon giao dien (Webpack release)...',
        'call npm run release >> "%LOG_FILE%" 2>&1',
        'if %errorlevel% neq 0 goto ROLLBACK',
        '',
        'echo [OK] Cap nhat thanh cong! >> "%LOG_FILE%"',
        'if exist "update.zip" del /f /q "update.zip"',
        'if exist "update_temp" rmdir /s /q "update_temp"',
        'if exist "update_backup" rmdir /s /q "update_backup"',
        'echo [!] Hoan tat cap nhat! Dang khoi dong lai...',
        'start "" "%CD%\\exec\\windows.bat"',
        '(goto) 2>nul & del "%~f0"',
        'exit /b 0',
        '',
        ':BACKUP_FAIL',
        'echo [LOI] Khong the sao luu ban cu. Da dung cap nhat de bao ve du lieu! >> "%LOG_FILE%"',
        'echo [LOI] Khong the sao luu ban cu. Xem log\\update.log',
        'pause',
        'exit /b 1',
        '',
        ':ROLLBACK',
        'echo [LOI] Cap nhat that bai! Dang khoi phuc tu update_backup... >> "%LOG_FILE%"',
        'echo [LOI] Cap nhat that bai! Dang khoi phuc ban cu...',
        'if exist "update_backup\\server" robocopy "update_backup\\server" "server" /E /NFL /NDL /NJH /NJS /NP /R:2 /W:1 >> "%LOG_FILE%"',
        'if exist "update_backup\\client" robocopy "update_backup\\client" "client" /E /NFL /NDL /NJH /NJS /NP /R:2 /W:1 >> "%LOG_FILE%"',
        'if exist "update_backup\\data" robocopy "update_backup\\data" "data" /E /NFL /NDL /NJH /NJS /NP /R:2 /W:1 >> "%LOG_FILE%"',
        'if exist "update_backup\\exec" robocopy "update_backup\\exec" "exec" /E /XF .env /NFL /NDL /NJH /NJS /NP /R:2 /W:1 >> "%LOG_FILE%"',
        'if exist "update_backup\\package.json" copy /y "update_backup\\package.json" "package.json" >nul',
        'if exist "update_backup\\package-lock.json" copy /y "update_backup\\package-lock.json" "package-lock.json" >nul',
        'echo [!] Da khoi phuc ban cu. Xem chi tiet loi tai log\\update.log',
        'pause',
        'exit /b 1',
        '',
    ].join('\r\n')
}

function buildUnixUpdateSh(projectRoot, options = {}) {
    const zipUrl = options.zipUrl || REPO_ZIP_URL
    const checkLines = REQUIRED_CORE_FILES.map((rel) => `  [ -f "update_temp/Auto-kvtm-main/${rel}" ] || { echo "[LOI] Thieu file loi: ${rel}"; exit 1; }`).join('\n')
    const postChecks = REQUIRED_CORE_FILES.map((rel) => `  [ -f "${rel}" ] || { echo "[LOI] Thieu file loi sau copy: ${rel}"; exit 1; }`).join('\n')
    const rsyncExcludes = [...EXCLUDED_DIRS, ...EXCLUDED_FILES].map((item) => `--exclude='${item}'`).join(' ')

    return `#!/bin/bash
set -euo pipefail
mkdir -p log
LOG_FILE="log/update.log"
echo "===== Update started $(date) =====" > "$LOG_FILE"

rollback() {
  echo "[LOI] Cap nhat that bai! Dang khoi phuc tu update_backup..." | tee -a "$LOG_FILE"
  if [ -d "update_backup" ]; then
    cp -rf update_backup/* . >> "$LOG_FILE" 2>&1 || true
  fi
  echo "[!] Da khoi phuc ban cu. Xem log tai $LOG_FILE"
}

echo "[0/6] Dang dung tien trinh cu..."
sleep 2
pkill -f "${projectRoot.replace(/"/g, '\\"')}.*node" 2>/dev/null || true
pkill -f "base-path=/wd/hub" 2>/dev/null || true
pkill -f "config/webpack.config.js" 2>/dev/null || true
sleep 2

LOCK_BEFORE=""
if [ -f "package-lock.json" ]; then
  LOCK_BEFORE="$(shasum -a 256 package-lock.json 2>/dev/null | awk '{print $1}' || sha256sum package-lock.json 2>/dev/null | awk '{print $1}' || true)"
fi

echo "[1/6] Dang tai ban cap nhat tu GitHub..."
rm -f update.zip
rm -rf update_temp
curl -fsSL -o update.zip '${zipUrl}' >> "$LOG_FILE" 2>&1 || wget -q -O update.zip '${zipUrl}' >> "$LOG_FILE" 2>&1

echo "[2/6] Dang giai nen va kiem tra file loi..."
unzip -oq update.zip -d update_temp >> "$LOG_FILE" 2>&1
${checkLines}

echo "[3/6] Dang sao luu ban cu..."
rm -rf update_backup
mkdir -p update_backup
for d in server client data exec; do
  if [ -d "$d" ]; then cp -a "$d" "update_backup/$d"; fi
done
[ -f package.json ] && cp -a package.json update_backup/package.json
[ -f package-lock.json ] && cp -a package-lock.json update_backup/package-lock.json
trap rollback ERR

echo "[4/6] Dang dong bo file (giu du lieu ca nhan)..."
if command -v rsync >/dev/null 2>&1; then
  rsync -a ${rsyncExcludes} update_temp/Auto-kvtm-main/ ./ >> "$LOG_FILE" 2>&1
else
  cp -rf update_temp/Auto-kvtm-main/* . >> "$LOG_FILE" 2>&1
fi
if [ ! -d "update_temp/Auto-kvtm-main/server/src/games/sky-garden/item_1000" ] && [ -d "server/src/games/sky-garden/item_1000" ]; then
  rm -rf server/src/games/sky-garden/item_1000
fi
${postChecks}

LOCK_AFTER=""
if [ -f "package-lock.json" ]; then
  LOCK_AFTER="$(shasum -a 256 package-lock.json 2>/dev/null | awk '{print $1}' || sha256sum package-lock.json 2>/dev/null | awk '{print $1}' || true)"
fi
if [ ! -d "node_modules" ] || [ "$LOCK_BEFORE" != "$LOCK_AFTER" ]; then
  echo "[5/6] Dang chay npm install..."
  npm install --no-audit --no-fund >> "$LOG_FILE" 2>&1
fi

echo "[6/6] Dang bien dich giao dien (Webpack release)..."
npm run release >> "$LOG_FILE" 2>&1
trap - ERR

rm -f update.zip
rm -rf update_temp update_backup
echo "[OK] Cap nhat thanh cong!" >> "$LOG_FILE"

if [ "$(uname)" == "Darwin" ]; then
    osascript -e "tell app \\"Terminal\\" to do script \\"cd '$(pwd)' && bash exec/unix.command\\""
else
    if command -v x-terminal-emulator >/dev/null 2>&1; then
        x-terminal-emulator -e "bash exec/unix.command" &
    elif command -v gnome-terminal >/dev/null 2>&1; then
        gnome-terminal -- bash exec/unix.command &
    else
        bash exec/unix.command &
    fi
fi

rm -f "$0"
`
}

async function handleGitUpdate(projectRoot, res) {
    try {
        const beforeHead = (await execAsync('git rev-parse HEAD', { cwd: projectRoot })).stdout.trim()
        const lockPath = path.resolve(projectRoot, 'package-lock.json')
        const lockBefore = sha256File(lockPath)

        try {
            await execAsync('git pull --ff-only', { cwd: projectRoot })
        } catch (gitError) {
            let dirtyFiles = ''
            try {
                dirtyFiles = (await execAsync('git status --short', { cwd: projectRoot })).stdout.trim()
            } catch (_) {}
            const detail = (gitError.stderr || gitError.message || '').trim()
            console.error('Git pull failed:', detail)
            return res.status(500).json({
                error: `Git pull thất bại (chưa ghi đè file của bạn): ${detail}${dirtyFiles ? `\nFile đang thay đổi:\n${dirtyFiles}` : ''}`,
            })
        }

        const missingCore = REQUIRED_CORE_FILES.filter((rel) => !fs.existsSync(path.resolve(projectRoot, rel)))
        if (missingCore.length > 0) {
            return res.status(500).json({
                error: `Thiếu file lõi sau khi cập nhật: ${missingCore.join(', ')}. Vui lòng kiểm tra git status / Windows Defender.`,
            })
        }

        const afterHead = (await execAsync('git rev-parse HEAD', { cwd: projectRoot })).stdout.trim()
        const lockAfter = sha256File(lockPath)
        let installedDeps = false
        if (!fs.existsSync(path.resolve(projectRoot, 'node_modules')) || lockBefore !== lockAfter) {
            await execAsync('npm install --no-audit --no-fund', { cwd: projectRoot })
            installedDeps = true
        }

        await execAsync('npm run release', { cwd: projectRoot })

        let changedFiles = []
        if (beforeHead && afterHead && beforeHead !== afterHead) {
            try {
                const diffOut = (await execAsync(`git diff --name-only ${beforeHead} ${afterHead}`, { cwd: projectRoot })).stdout
                changedFiles = diffOut.split(/\r?\n/).map((l) => l.trim()).filter(Boolean)
            } catch (_) {}
        }
        const needsRestart = installedDeps || changedFiles.some((f) => f.startsWith('server/') || f === 'package.json' || f === 'package-lock.json')

        return res.json({
            success: true,
            installedDeps,
            needsRestart,
            updated: beforeHead !== afterHead,
            message: needsRestart
                ? 'Cập nhật thành công! Vui lòng tắt hẳn tool và chạy lại exec/windows.bat để áp dụng thay đổi backend.'
                : 'Cập nhật thành công! Vui lòng tải lại trang (nhấn F5) để dùng phiên bản mới.',
        })
    } catch (err) {
        const detail = (err.stderr || err.message || String(err)).trim()
        console.error('Update failed:', detail)
        return res.status(500).json({ error: `Cập nhật thất bại: ${detail}` })
    }
}

function updateApp(req, res) {
    const projectRoot = path.resolve(__dirname, '../../../')
    const gitDir = path.resolve(projectRoot, '.git')

    if (fs.existsSync(gitDir)) {
        return handleGitUpdate(projectRoot, res)
    }

    // --- CASE 2: ZIP Installation (No Git) ---
    try {
        const isWindows = process.platform === 'win32'
        if (isWindows) {
            const updateBatPath = path.resolve(projectRoot, 'update.bat')
            fs.writeFileSync(updateBatPath, buildWindowsUpdateBat(projectRoot), 'utf8')
            const child = spawn('cmd.exe', ['/c', 'start', '""', 'update.bat'], {
                cwd: projectRoot,
                detached: true,
                stdio: 'ignore',
            })
            child.unref()
        } else {
            const updateShPath = path.resolve(projectRoot, 'update.sh')
            fs.writeFileSync(updateShPath, buildUnixUpdateSh(projectRoot), 'utf8')
            fs.chmodSync(updateShPath, '755')
            const child = spawn('sh', ['./update.sh'], {
                cwd: projectRoot,
                detached: true,
                stdio: 'ignore',
            })
            child.unref()
        }

        res.json({
            success: true,
            needsRestart: true,
            message: 'Phát hiện bản ZIP. Đang tắt tiến trình cũ, sao lưu, kiểm tra file lõi, cập nhật và khởi động lại... Xem log chi tiết tại log/update.log.',
        })

        setTimeout(() => {
            process.exit(0)
        }, 1000)
    } catch (e) {
        res.status(500).json({ error: 'Failed to initialize ZIP update: ' + e.message })
    }
}

module.exports = {
    updateApp,
    buildWindowsUpdateBat,
    buildUnixUpdateSh,
    REQUIRED_CORE_FILES,
    EXCLUDED_DIRS,
    EXCLUDED_FILES,
    MIRROR_CLEAN_SUBDIRS,
}
