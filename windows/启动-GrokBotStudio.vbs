' Silent Windows launcher for GrokBot Studio (pure ASCII for universal wscript.exe compatibility)
Option Explicit
Dim sh, fso, root, dataDir, port, nodeExe, cmd, edgePath, chromePath, url, i, http
Set sh = CreateObject("WScript.Shell")
Set fso = CreateObject("Scripting.FileSystemObject")
root = fso.GetParentFolderName(WScript.ScriptFullName)
If Not fso.FileExists(root & "\src\server.mjs") Then
  Dim parentRoot
  parentRoot = fso.GetParentFolderName(root)
  If fso.FileExists(parentRoot & "\src\server.mjs") Then root = parentRoot
End If
port = "3010"
url = "http://127.0.0.1:" & port & "/"

If fso.FileExists(root & "\GrokBotStudio.exe") Then
  sh.Run """" & root & "\GrokBotStudio.exe""", 1, False
  WScript.Quit 0
End If

dataDir = sh.ExpandEnvironmentStrings("%APPDATA%\GrokBot Studio")
If Not fso.FolderExists(dataDir) Then fso.CreateFolder(dataDir)

nodeExe = "node.exe"
If fso.FileExists(root & "\runtime\node.exe") Then nodeExe = """" & root & "\runtime\node.exe"""

cmd = "cmd /c set ""GROKBOT_DATA_DIR=" & dataDir & """ && set ""NODE_USE_ENV_PROXY=1"" && " & nodeExe & " """ & root & "\src\server.mjs"" " & port & " >> """ & dataDir & "\grokbot2api.log"" 2>&1"
sh.CurrentDirectory = root
sh.Run cmd, 0, False

For i = 1 To 60
  On Error Resume Next
  Set http = CreateObject("MSXML2.ServerXMLHTTP.6.0")
  http.setTimeouts 500, 500, 500, 500
  http.open "GET", "http://127.0.0.1:" & port & "/healthz", False
  http.send
  If Err.Number = 0 And http.status = 200 Then Exit For
  Err.Clear
  WScript.Sleep 250
Next

edgePath = sh.ExpandEnvironmentStrings("%ProgramFiles(x86)%\Microsoft\Edge\Application\msedge.exe")
If Not fso.FileExists(edgePath) Then edgePath = sh.ExpandEnvironmentStrings("%ProgramFiles%\Microsoft\Edge\Application\msedge.exe")
chromePath = sh.ExpandEnvironmentStrings("%ProgramFiles%\Google\Chrome\Application\chrome.exe")

If fso.FileExists(edgePath) Then
  sh.Run """" & edgePath & """ --app=" & url & " --window-size=1240,820 --user-data-dir=""" & dataDir & "\ui-profile""", 1, False
ElseIf fso.FileExists(chromePath) Then
  sh.Run """" & chromePath & """ --app=" & url & " --window-size=1240,820 --user-data-dir=""" & dataDir & "\ui-profile""", 1, False
Else
  sh.Run url, 1, False
End If
