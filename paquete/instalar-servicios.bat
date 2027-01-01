@echo off
rem Instala NEXUS REMOTE como servicios de Windows, o lo actualiza. Pide permiso de
rem administrador. Se deshace con quitar-servicios.bat.
cd /d "%~dp0"
.\nexus-instalador.exe instalar
if errorlevel 1 pause
