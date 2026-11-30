@echo off
cd /d "%~dp0"
if not exist node_modules call npm install
echo Oppna http://localhost:3000/tv?solo=1 i webblasaren
node server.js
pause
