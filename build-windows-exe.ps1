# =====================================================================
# ARMA COMMANDER - Windows EXE Build Script (PowerShell)
# =====================================================================

Set-Location -Path $PSScriptRoot

$OutputEncoding = [System.Text.Encoding]::UTF8
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
$env:CSC_IDENTITY_AUTO_DISCOVERY = "false"
$env:ELECTRON_BUILDER_ALLOW_UNRESOLVED_DEPENDENCIES = "true"

Write-Host "=====================================================================" -ForegroundColor Cyan
Write-Host "   ARMA COMMANDER - Windows EXE Build                                " -ForegroundColor Cyan
Write-Host "=====================================================================" -ForegroundColor Cyan

if (Test-Path "$PSScriptRoot\project\package.json") {
    Write-Host "[Info] Switching to project\ directory..." -ForegroundColor Yellow
    Set-Location -Path "$PSScriptRoot\project"
}

if (-not (Test-Path "package.json")) {
    if (Test-Path "$PSScriptRoot\package.json") {
        Set-Location -Path $PSScriptRoot
    } else {
        Write-Host "[ERROR] package.json not found in $PWD" -ForegroundColor Red
        Read-Host "Press Enter to exit..."
        exit 1
    }
}

if (Test-Path "scripts\build-runner.cjs") {
    node "scripts\build-runner.cjs"
    if ($LASTEXITCODE -ne 0) {
        Write-Host "[ERROR] Build failed with exit code $LASTEXITCODE" -ForegroundColor Red
        Read-Host "Press Enter to exit..."
        exit $LASTEXITCODE
    }
} elseif (Test-Path "$PSScriptRoot\scripts\build-runner.cjs") {
    node "$PSScriptRoot\scripts\build-runner.cjs"
    if ($LASTEXITCODE -ne 0) {
        Write-Host "[ERROR] Build failed with exit code $LASTEXITCODE" -ForegroundColor Red
        Read-Host "Press Enter to exit..."
        exit $LASTEXITCODE
    }
} else {
    Write-Host "[Info] scripts\build-runner.cjs not found. Running direct build with mirror fallback..." -ForegroundColor Yellow
    $registries = @(
        "https://registry.npmjs.org/",
        "https://registry.npmmirror.com/",
        "https://mirrors.cloud.tencent.com/npm/",
        "https://mirrors.huaweicloud.com/repository/npm/",
        "https://registry.yarnpkg.com/"
    )
    $origLock = if (Test-Path "package-lock.json") { Get-Content "package-lock.json" -Raw } else { $null }
    $npmOk = $false
    try {
        foreach ($reg in $registries) {
            Write-Host "  -> Trying npm registry: $reg" -ForegroundColor Cyan
            if ($reg -ne "https://registry.npmjs.org/") {
                $env:ELECTRON_MIRROR = "https://cdn.npmmirror.com/binaries/electron/"
                $env:ELECTRON_BUILDER_BINARIES_MIRROR = "https://cdn.npmmirror.com/binaries/electron-builder-binaries/"
                if ($origLock) {
                    $origLock.Replace("https://registry.npmjs.org/", $reg) | Set-Content "package-lock.json" -NoNewline
                }
            } elseif ($origLock) {
                $origLock | Set-Content "package-lock.json" -NoNewline
            }
            npm install --legacy-peer-deps --registry=$reg --fetch-timeout=35000 --fetch-retries=2 --no-audit --no-fund
            if ($LASTEXITCODE -eq 0) { $npmOk = $true; break }
        }
    } finally {
        if ($origLock) { $origLock | Set-Content "package-lock.json" -NoNewline }
    }
    if (-not $npmOk -and -not (Test-Path "node_modules\vite")) {
        Write-Host "[ERROR] Failed to install npm dependencies from all mirrors." -ForegroundColor Red
        Read-Host "Press Enter to exit..."
        exit 1
    }
    npx vite build
    if ($LASTEXITCODE -ne 0) {
        Write-Host "[ERROR] Vite build failed!" -ForegroundColor Red
        Read-Host "Press Enter to exit..."
        exit $LASTEXITCODE
    }
    npx electron-builder --win --x64 --publish never
    if ($LASTEXITCODE -ne 0) {
        Write-Host "[ERROR] Electron Builder failed!" -ForegroundColor Red
        Read-Host "Press Enter to exit..."
        exit $LASTEXITCODE
    }
}

if (Test-Path "release") {
    Invoke-Item "release"
}

Write-Host ""
Read-Host "Press Enter to finish..."
