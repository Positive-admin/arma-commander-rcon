@echo off
setlocal enabledelayedexpansion
cd /d "%~dp0"
title Arma Commander RCON - Build Windows EXE
color 0A

echo =====================================================================
echo    ARMA COMMANDER RCON - Windows EXE Builder
echo =====================================================================
echo Working directory: %CD%
echo.

:: 1. Check Node.js
where node >nul 2>nul
if %errorlevel% neq 0 (
    color 0C
    echo [ERROR] Node.js is not installed on this PC!
    echo Please download and install Node.js 18+ from https://nodejs.org
    echo.
    pause
    exit /b 1
)

:: 2. Locate project folder (support both root and subfolder project\)
if exist "%~dp0project\package.json" (
    echo [Info] Found project\ subfolder, switching directory...
    cd /d "%~dp0project"
)

if not exist "package.json" (
    if exist "%~dp0package.json" (
        cd /d "%~dp0"
    ) else (
        color 0C
        echo [ERROR] package.json was not found in:
        echo %CD%
        echo Please ensure build-windows-exe.bat is in the project folder.
        echo.
        pause
        exit /b 1
    )
)

:: 3. Execute build via build-runner.cjs (avoids any batch parsing / quoting issues)
if exist "scripts\build-runner.cjs" goto :run_runner_local
if exist "%~dp0scripts\build-runner.cjs" goto :run_runner_root
goto :fallback_build

:run_runner_local
node "scripts\build-runner.cjs"
if errorlevel 1 goto :build_error
goto :build_success

:run_runner_root
node "%~dp0scripts\build-runner.cjs"
if errorlevel 1 goto :build_error
goto :build_success

:fallback_build
:: 4. Fallback execution if scripts\build-runner.cjs is missing
echo [Info] scripts\build-runner.cjs not found. Running direct build steps...

set "APP_VER="
set /p APP_VER="Enter application version to compile (e.g. 0.2.8, press Enter for package.json default): "
if not "%APP_VER%"=="" (
    set "VITE_APP_VERSION=%APP_VER%"
    set "APP_BUILD_VERSION=%APP_VER%"
    node -e "const fs=require('fs');const p=JSON.parse(fs.readFileSync('package.json','utf8'));p.version=process.env.APP_BUILD_VERSION.trim().replace(/^v/i,'');fs.writeFileSync('package.json',JSON.stringify(p,null,2));"
)

echo [1/3] Checking availability and installing npm dependencies (with mirror fallback)...
set "NPM_OK=0"
for %%R in (
    "https://registry.npmjs.org/"
    "https://registry.npmmirror.com/"
    "https://mirrors.cloud.tencent.com/npm/"
    "https://mirrors.huaweicloud.com/repository/npm/"
    "https://registry.yarnpkg.com/"
) do (
    if "!NPM_OK!"=="0" (
        echo [Info] Trying registry: %%~R
        if not "%%~R"=="https://registry.npmjs.org/" (
            set "ELECTRON_MIRROR=https://cdn.npmmirror.com/binaries/electron/"
            set "ELECTRON_BUILDER_BINARIES_MIRROR=https://cdn.npmmirror.com/binaries/electron-builder-binaries/"
            if exist "package-lock.json" (
                node -e "const fs=require('fs');if(!fs.existsSync('package-lock.json.bak'))fs.copyFileSync('package-lock.json','package-lock.json.bak');const s=fs.readFileSync('package-lock.json.bak','utf8').replace(/https:\/\/registry\.npmjs\.org\//g,process.argv[1]);fs.writeFileSync('package-lock.json',s);" "%%~R"
            )
        ) else (
            if exist "package-lock.json.bak" copy /y "package-lock.json.bak" "package-lock.json" >nul
        )
        call npm install --legacy-peer-deps --registry="%%~R" --fetch-timeout=35000 --fetch-retries=2 --no-audit --no-fund
        if !errorlevel! equ 0 (
            set "NPM_OK=1"
        ) else (
            call npm install --legacy-peer-deps --force --registry="%%~R" --fetch-timeout=35000 --fetch-retries=2 --no-audit --no-fund
            if !errorlevel! equ 0 set "NPM_OK=1"
        )
    )
)
if exist "package-lock.json.bak" (
    move /y "package-lock.json.bak" "package-lock.json" >nul
)
if "!NPM_OK!"=="0" (
    if exist "node_modules\vite" (
        echo [Warning] Mirrors unreachable, continuing with existing local node_modules...
    ) else (
        goto :build_error
    )
)

echo [2/3] Building web application with Vite...
if exist "dist" rd /s /q "dist"
call npx vite build
if !errorlevel! neq 0 goto :build_error
if not exist "dist\index.html" goto :build_error

echo [3/3] Packaging Windows EXE with Electron Builder...
set CSC_IDENTITY_AUTO_DISCOVERY=false
set ELECTRON_BUILDER_ALLOW_UNRESOLVED_DEPENDENCIES=true
call npx electron-builder --win --x64 --publish never
if !errorlevel! neq 0 (
    echo [Warning] Retrying Electron Builder using CDN mirror...
    set "ELECTRON_MIRROR=https://npmmirror.com/mirrors/electron/"
    set "ELECTRON_BUILDER_BINARIES_MIRROR=https://npmmirror.com/mirrors/electron-builder-binaries/"
    call npx electron-builder --win --x64 --publish never
    if !errorlevel! neq 0 goto :build_error
)

echo [Node EXE] Packaging Arma-Commander-Node-Setup.exe (ARMA_APP_ROLE=node, appId=com.armacommander.node)...
set "ARMA_APP_ROLE=node"
node -e "require('fs').writeFileSync('electron/node-role.json', JSON.stringify({ role: 'node', builtAt: new Date().toISOString() }, null, 2));"
call npx electron-builder --win nsis --x64 --publish never -c.appId=com.armacommander.node -c.productName="Arma Commander Node" -c.nsis.artifactName="Arma-Commander-Node-Setup.${ext}"
set "NODE_BUILD_ERR=!errorlevel!"
if exist "electron\node-role.json" del /f /q "electron\node-role.json"
set "ARMA_APP_ROLE="
if !NODE_BUILD_ERR! neq 0 goto :build_error

:build_success
echo.
echo =====================================================================
echo    SUCCESS - Ready .EXE files are generated in: release\
echo    Upload ready EXE to GitHub Releases / Yandex.Disk
echo =====================================================================
echo.
pause
endlocal
exit /b 0

:build_error
color 0C
echo.
echo =====================================================================
echo    [ERROR] Build failed. Check the console output above.
echo =====================================================================
echo.
pause
endlocal
exit /b 1
