@echo off
cd /d "%~dp0"
set "TARGET=%~dp0avvia-in-background.vbs"
set "SHORTCUT=%APPDATA%\Microsoft\Windows\Start Menu\Programs\Startup\BraveVideoDownloaderCompanion.lnk"

powershell -NoProfile -Command "$ws = New-Object -ComObject WScript.Shell; $s = $ws.CreateShortcut('%SHORTCUT%'); $s.TargetPath = 'wscript.exe'; $s.Arguments = '\"%TARGET%\"'; $s.WorkingDirectory = '%~dp0'; $s.Description = 'Avvia in background il companion di DropBot'; $s.Save()"

echo.
echo Avvio automatico installato correttamente!
echo Collegamento creato in: %SHORTCUT%
echo.
pause
