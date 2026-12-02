@echo off
echo Arresto del companion DropBot...
powershell -NoProfile -Command "try { Invoke-RestMethod -Method Post -Uri 'http://127.0.0.1:48721/api/shutdown' -TimeoutSec 3 | Out-Null; Write-Host 'Companion arrestato correttamente.' } catch { Write-Host 'Il companion non risultava in esecuzione.' }"
timeout /t 2 >nul
