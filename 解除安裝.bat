@echo off
chcp 65001 >nul
if not exist "%~dp0zh-TW\setup.ps1" (
  echo 請先把整個 ZIP 解壓縮，再執行這個檔案。
  pause
  exit /b 1
)
powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%~dp0zh-TW\setup.ps1" -Action uninstall %*
