@echo off
title DropBot - Companion Locale
cd /d "%~dp0"

if not exist "companion\bin\yt-dlp.exe" (
  echo [Setup] Primo avvio: verifica e download di yt-dlp.exe...
  node companion\setup.js
  if errorlevel 1 (
    echo.
    echo [ERRORE] Setup fallito. Verifica la connessione internet o Node.js.
    pause
    exit /b 1
  )
)

echo.
node companion\server.js
if errorlevel 1 (
  echo.
  echo [ERRORE] Il companion si e' arrestato con un errore.
  pause
)
