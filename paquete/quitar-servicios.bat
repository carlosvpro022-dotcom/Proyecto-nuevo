@echo off
rem Quita los servicios. La aplicacion se queda con los dispositivos que haya ahora.
cd /d "%~dp0"
.\nexus-instalador.exe quitar
if errorlevel 1 pause
