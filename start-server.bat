@echo off
chcp 65001 >nul
title Arma Commander — Native Rust Server 24/7 (Port 3000)
if "%PORT%"=="" set PORT=3000
echo ====================================================================
echo   Arma Commander — Native Rust 24/7 Server (Port %PORT%)
echo ====================================================================
"%~dp0target\release\arma-commander-server.exe"
pause
