@echo off
rem Arranca NEXUS REMOTE para probarlo en este mismo PC.
rem El servidor escucha solo en 127.0.0.1: nadie llega a el desde fuera.
cd /d "%~dp0"

rem Primero la aplicacion, antes de que exista el testigo: no necesita verlo en su
rem entorno, se le pega a mano.
start "" .\nexus-host.exe

rem El testigo que pide la aplicacion la primera vez. Se genera uno nuevo en cada
rem arranque y no sale de este PC.
for /f %%t in ('powershell -NoProfile -Command "[guid]::NewGuid().Guid+[guid]::NewGuid().Guid"') do set NEXUS_HOST_ENROLLMENT_TOKEN=%%t
if not defined NEXUS_HOST_ENROLLMENT_TOKEN (
  echo No se pudo generar el testigo de alta.
  pause
  exit /b 1
)

set NEXUS_BIND_ADDRESS=127.0.0.1:8443
set NEXUS_PUBLIC_URL=ws://127.0.0.1:8443/v1/signaling
set NEXUS_ALLOW_NO_RELAY=true
set NEXUS_WEB_ROOT=web

echo.
echo  Direccion del servidor:  ws://127.0.0.1:8443/v1/signaling
echo  Testigo de alta:         %NEXUS_HOST_ENROLLMENT_TOKEN%
echo.
echo  Copielos en la aplicacion como explica LEAME.txt.
echo  Deje esta ventana abierta mientras la usa. Cerrarla detiene el servidor.
echo.

.\nexus-signaling.exe
echo.
echo  El servidor se ha detenido.
pause
