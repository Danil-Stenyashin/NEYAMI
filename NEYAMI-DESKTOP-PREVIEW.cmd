@echo off
chcp 65001 >nul
setlocal
cd /d "%~dp0"
set "NEYAMI_DESKTOP_PROFILE=%LOCALAPPDATA%\NEYAMI-DesktopPreview-20261217"
if not defined NEYAMI_DESKTOP_PORT set "NEYAMI_DESKTOP_PORT=43113"
where node >nul 2>nul || goto failed
node scripts\check-node.js || goto failed
if not exist "node_modules\.bin\electron.cmd" (
  call npm ci --no-audit --no-fund || goto failed
)
call npm run desktop
if errorlevel 1 goto failed
goto end

:failed
echo Не удалось открыть копию. Проверьте Node.js, интернет для первой установки и свободен ли порт.
pause
:end
endlocal
