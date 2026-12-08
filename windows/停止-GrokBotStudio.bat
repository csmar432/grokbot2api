@echo off
chcp 65001 >nul
echo 正在停止 GrokBot Studio 后台服务...
taskkill /F /IM GrokBotStudio.exe >nul 2>&1
powershell -NoProfile -Command "Get-CimInstance Win32_Process | Where-Object { $_.CommandLine -like '*grokbot2api*server.mjs*' -or $_.CommandLine -like '*GrokBotStudio*server.mjs*' } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }"
echo 已停止。
timeout /t 2 >nul
