@echo off
chcp 65001 >nul
setlocal
cd /d "%~dp0"

set "GROKBOT_DATA_DIR=%APPDATA%\GrokBot Studio"
if not exist "%GROKBOT_DATA_DIR%" mkdir "%GROKBOT_DATA_DIR%"
set "NODE_USE_ENV_PROXY=1"

where node.exe >nul 2>&1
if errorlevel 1 (
  echo [x] 未找到 node.exe，请先安装 Node.js 22+ : https://nodejs.org/
  pause
  exit /b 1
)

echo ==================================================
echo   GrokBot Studio (Windows 调试模式)
echo   地址: http://127.0.0.1:3010/
echo   数据: %GROKBOT_DATA_DIR%
echo ==================================================
start "" http://127.0.0.1:3010/
node.exe "%~dp0src\server.mjs" 3010
pause
