@echo off
cd /d "%~dp0"
node companion\setup.js --uninstall-native
pause
