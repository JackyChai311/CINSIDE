Set WshShell = CreateObject("WScript.Shell")
WshShell.Run "cmd /c """ & "d:\CINSIDE\start-mini.bat" & """", 0, False
Set WshShell = Nothing
