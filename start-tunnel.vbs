Option Explicit

' Starts the phone tunnel supervisor in the background (no window).
' Safe to run again: it exits if a supervisor is already alive.
Dim sh, fso, base, nodeExe
Set sh = CreateObject("WScript.Shell")
Set fso = CreateObject("Scripting.FileSystemObject")

base = fso.GetParentFolderName(WScript.ScriptFullName)
nodeExe = sh.ExpandEnvironmentStrings("%ProgramFiles%\nodejs\node.exe")
If Not fso.FileExists(nodeExe) Then nodeExe = "node.exe"

If Not fso.FileExists(base & "\tunnel.js") Then WScript.Quit 0

sh.CurrentDirectory = base
sh.Run "cmd /c """"" & nodeExe & """ tunnel.js 1>> tunnel.log 2>&1""", 0, False
