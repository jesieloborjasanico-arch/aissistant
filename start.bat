@echo off
rem Start My Assistant locally. Double-click this file.
cd /d "%~dp0"
if not exist node_modules (
  echo Installing dependencies...
  call npm install
)
echo Starting on http://localhost:3000
start "" http://localhost:3000
node server.js
pause
