$ErrorActionPreference = 'Stop'
$env:PATH = "$env:USERPROFILE\.cargo\bin;$env:PATH"
$env:CARGO_BUILD_JOBS = "2"

$pkg = Get-Content "package.json" -Raw | ConvertFrom-Json
$ver = $pkg.version

Write-Host "=== Arma Commander v$ver (Rust + Tauri 2) Local Build ===" -ForegroundColor Cyan

Write-Host "`n[1/5] Checking TypeScript..." -ForegroundColor Yellow
.\node_modules\.bin\tsc.cmd --noEmit
if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }

Write-Host "`n[2/5] Running Rust unit tests..." -ForegroundColor Yellow
cargo test -j 2 -p arma-rcon-core -p arma-moderation-core -p arma-commander-server
if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }

Write-Host "`n[3/5] Building Native Rust 24/7 Server + Windows Service binary..." -ForegroundColor Yellow
cargo build -j 2 --release -p arma-commander-server
if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
New-Item -ItemType Directory -Force -Path "src-tauri-server\binaries" | Out-Null
Copy-Item "target\release\arma-commander-server.exe" "src-tauri-server\binaries\arma-commander-server-x86_64-pc-windows-msvc.exe" -Force

Write-Host "`n[4/5] Building Tauri 2 Client NSIS Installer..." -ForegroundColor Yellow
npm.cmd run tauri:build -- -- -j 2
if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }

Write-Host "`n[5/5] Building Tauri 2 Server 24/7 NSIS Installer..." -ForegroundColor Yellow
Push-Location "src-tauri-server"
..\node_modules\.bin\tauri.cmd build -- -j 2
$srvExit = $LASTEXITCODE
Pop-Location
if ($srvExit -ne 0) { exit $srvExit }

Write-Host "`n=== BUILD COMPLETE (v$ver, Port 3000) ===" -ForegroundColor Green
Get-ChildItem "target\release\bundle\nsis\*_$ver`_*.exe", "target\release\arma-commander-server.exe" -ErrorAction SilentlyContinue | Select-Object FullName, @{Name='SizeMB';Expression={[math]::Round($_.Length/1MB,2)}}
