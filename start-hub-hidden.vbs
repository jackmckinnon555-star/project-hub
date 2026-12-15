' Project Hub launcher.
' Starts the local hub server hidden (only if it isn't already running),
' then opens the browser to the hub. Mirrors tra-dashboard\start-dashboard-hidden.vbs.

Option Explicit

Dim objShell, alreadyRunning, xhr
Set objShell = CreateObject("WScript.Shell")

' --- Single-instance probe: is something already serving on :7777? ---
alreadyRunning = False
On Error Resume Next
Set xhr = CreateObject("MSXML2.XMLHTTP")
xhr.Open "GET", "http://127.0.0.1:7777/api/status?id=__ping", False
xhr.Send
If Err.Number = 0 And xhr.Status > 0 Then alreadyRunning = True
On Error GoTo 0

' --- Start the server hidden if needed ---
If Not alreadyRunning Then
    objShell.CurrentDirectory = "D:\Claude\project-hub"
    objShell.Run "cmd /c ""C:\Program Files\nodejs\node.exe"" server.js", 0, False
    WScript.Sleep 1000   ' give the server a moment to bind
End If

' --- Always open the hub in the default browser ---
objShell.Run "http://localhost:7777/", 1, False
