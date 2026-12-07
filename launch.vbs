Option Explicit

' My Assistant launcher: starts the local server if needed, then opens the app window.
Dim sh, base, nodeExe, browser, url, serverOnly, i, up, fso
Set sh = CreateObject("WScript.Shell")
Set fso = CreateObject("Scripting.FileSystemObject")

base = fso.GetParentFolderName(WScript.ScriptFullName)
nodeExe = sh.ExpandEnvironmentStrings("%ProgramFiles%\nodejs\node.exe")
browser = sh.ExpandEnvironmentStrings("%ProgramFiles%\Google\Chrome\Application\chrome.exe")
If Not fso.FileExists(browser) Then browser = sh.ExpandEnvironmentStrings("%ProgramFiles(x86)%\Google\Chrome\Application\chrome.exe")
If Not fso.FileExists(browser) Then browser = "chrome.exe"
If Not fso.FileExists(nodeExe) Then nodeExe = "node.exe"
url = "http://localhost:3000/"
serverOnly = False

For i = 0 To WScript.Arguments.Count - 1
  If LCase(WScript.Arguments(i)) = "--startup" Then serverOnly = True
Next

If Not ServerUp() Then
  sh.CurrentDirectory = base
  sh.Run "cmd /c """"" & nodeExe & """ server.js 1>> server.log 2>&1""", 0, False
  up = False
  For i = 1 To 60
    WScript.Sleep 250
    If ServerUp() Then
      up = True
      Exit For
    End If
  Next
End If

If Not serverOnly Then
  sh.Run """" & browser & """ --app=" & url, 1, False
End If

' Phone tunnel: starts the watchdog that keeps the public link alive.
If fso.FileExists(base & "\start-tunnel.vbs") Then
  sh.Run "wscript.exe """ & base & "\start-tunnel.vbs""", 0, False
End If

Function ServerUp()
  Dim http
  On Error Resume Next
  Set http = CreateObject("MSXML2.ServerXMLHTTP.6.0")
  http.setTimeouts 400, 400, 1000, 1000
  http.open "GET", url, False
  http.send
  If Err.Number = 0 Then
    ServerUp = True
  Else
    ServerUp = False
  End If
  On Error GoTo 0
End Function
