@echo off
set "SHORTCUT=%APPDATA%\Microsoft\Windows\Start Menu\Programs\Startup\BraveVideoDownloaderCompanion.lnk"
if exist "%SHORTCUT%" (
  del /f /q "%SHORTCUT%"
  echo Avvio automatico rimosso correttamente.
) else (
  echo Nessun collegamento di avvio automatico trovato.
)
pause
