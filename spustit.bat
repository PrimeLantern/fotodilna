@echo off
rem Spusti Fotodilnu v pocitaci. Okno nechte otevrene, dokud s aplikaci pracujete.
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0server.ps1"
if errorlevel 1 pause
