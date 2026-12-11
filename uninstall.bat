@echo off
:: Farm2Bill — Uninstallation Script
title Uninstalling Farm2Bill...

net session >nul 2>&1
if %errorlevel% neq 0 (
    echo Administrator permission required. Right click and Run as administrator.
    pause
    exit /b 1
)

echo Terminating running POS processes...
taskkill /f /im "Farm2Bill.exe" >nul 2>&1

echo Removing Desktop and Start Menu Shortcuts...
powershell -NoProfile -Command ^
  "Remove-Item -Path \"$([Environment]::GetFolderPath('Desktop'))\Farm2Bill.lnk\" -Force -ErrorAction SilentlyContinue; " ^
  "Remove-Item -Path \"$([Environment]::GetFolderPath('CommonStartMenu'))\Programs\Farm2Bill.lnk\" -Force -ErrorAction SilentlyContinue;"

echo Removing Windows Boot Auto-Start...
reg delete "HKLM\Software\Microsoft\Windows\CurrentVersion\Run" /v "Farm2Bill" /f >nul 2>&1

echo Removing Control Panel Registration...
reg delete "HKLM\Software\Microsoft\Windows\CurrentVersion\Uninstall\Farm2Bill" /f >nul 2>&1

echo Safeguarding database and creating backup...
if not exist "%ProgramData%\Farm2Bill\data" mkdir "%ProgramData%\Farm2Bill\data" >nul 2>&1
if not exist "%ProgramData%\Farm2Bill\backups" mkdir "%ProgramData%\Farm2Bill\backups" >nul 2>&1
if exist "%ProgramFiles%\Farm2Bill\data\pos.db" (
    if not exist "%ProgramData%\Farm2Bill\data\pos.db" (
        copy /y "%ProgramFiles%\Farm2Bill\data\pos.db" "%ProgramData%\Farm2Bill\data\pos.db" >nul 2>&1
    )
    copy /y "%ProgramFiles%\Farm2Bill\data\pos.db" "%ProgramData%\Farm2Bill\backups\pos_backup_uninstall.db" >nul 2>&1
)
if exist "%ProgramData%\Farm2Bill\data\pos.db" (
    copy /y "%ProgramData%\Farm2Bill\data\pos.db" "%ProgramData%\Farm2Bill\backups\pos_backup_uninstall.db" >nul 2>&1
)

echo Removing Program Files...
rmdir /s /q "%ProgramFiles%\Farm2Bill" >nul 2>&1

echo.
echo ================================================================
echo  Farm2Bill has been uninstalled successfully.
echo  Note: Your database in C:\ProgramData\Farm2Bill was preserved.
echo ================================================================
echo.
pause
