Option Explicit

Dim shell, fso, appDir, request, command
Set shell = CreateObject("WScript.Shell")
Set fso = CreateObject("Scripting.FileSystemObject")
appDir = fso.GetParentFolderName(WScript.ScriptFullName)

On Error Resume Next
Set request = CreateObject("MSXML2.XMLHTTP")
request.Open "GET", "http://127.0.0.1:4173/api/health", False
request.Send
If request.Status <> 200 Then
  command = "cmd.exe /c cd /d """ & appDir & """ && node server.mjs > """ & appDir & "\server.log"" 2>&1"
  shell.Run command, 0, False
End If
On Error GoTo 0

WScript.Sleep 1500
shell.Run "http://127.0.0.1:4173", 1, False
