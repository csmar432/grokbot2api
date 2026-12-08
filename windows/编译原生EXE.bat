@echo off
chcp 65001 >nul
setlocal
cd /d "%~dp0"

set CSC=C:\Windows\Microsoft.NET\Framework64\v4.0.30319\csc.exe
if not exist "%CSC%" set CSC=C:\Windows\Microsoft.NET\Framework\v4.0.30319\csc.exe
if not exist "%CSC%" (
  echo [x] 未找到 .NET Framework csc.exe，请直接使用 启动-GrokBotStudio.vbs
  pause
  exit /b 1
)

echo [1/2] 正在编译原生 Windows 托盘应用 GrokBotStudio.exe ...
"%CSC%" /nologo /target:winexe /optimize+ /win32icon:"GrokBotStudio.ico" ^
  /reference:System.dll /reference:System.Drawing.dll /reference:System.Windows.Forms.dll ^
  /out:"GrokBotStudio.exe" "GrokBotStudio.cs"

if errorlevel 1 (
  echo [x] 编译失败
  pause
  exit /b 1
)

echo [2/2] 编译成功！已生成带图标的 GrokBotStudio.exe
echo 双击 GrokBotStudio.exe 即可在右下角托盘常驻并打开独立软件窗口。
pause
