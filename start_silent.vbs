' Farm2Bill — Silent Background Launcher (Windows)
' WHAT IT IS:
'   A standard Windows VBScript runner that launches Farm2Bill.exe
'   in the background with zero visible console window.

Set fso = CreateObject("Scripting.FileSystemObject")
strPath = fso.GetParentFolderName(WScript.ScriptFullName)
Set WshShell = CreateObject("WScript.Shell")
WshShell.CurrentDirectory = strPath
WshShell.Run """" & strPath & "\Farm2Bill.exe"" -headless -port 8080 -db ""C:\ProgramData\Farm2Bill\data\pos.db""", 0, False
Set WshShell = Nothing
