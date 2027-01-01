# Instala de verdad el Supervisor y el agente en una maquina de usar y tirar, y comprueba
# que hacen lo que deben. Necesita los programas ya compilados en la carpeta que se le da.
#
# Crea servicios del sistema: por eso se niega a correr fuera de GitHub.
param([Parameter(Mandatory)][string]$Programas)
$ErrorActionPreference = 'Stop'
if ($env:GITHUB_ACTIONS -ne 'true') { throw 'Esto solo se ejecuta en GitHub' }

$nucleo = 'NexusRemoteNucleo'; $supervisor = 'NexusRemoteSupervisor'
$destino = Join-Path $env:ProgramFiles 'NexusRemotePrueba'
$datos = Join-Path $env:ProgramData 'NexusRemote'
$compartida = 'C:\Users\Public\nexus-prueba'
$script:mal = 0

function Comprobar([bool]$bien, [string]$que) {
  if ($bien) { "  ok   $que" } else { $script:mal++; "  MAL  $que" }
}
# `sc` a secas es otra orden de PowerShell. Y a un programa no se le pueden pasar comillas
# de dentro sin que PowerShell 5.1 las pierda: lo que las lleva va por New-Service o CIM.
function Servicio { $salida = & sc.exe @args; if ($LASTEXITCODE -ne 0) { throw "sc.exe $args : $salida" } }
function Registro([string]$de) {
  $archivo = Join-Path $datos "$de\$de.log"
  if (Test-Path $archivo) { @(Get-Content $archivo -Encoding UTF8) } else { @() }
}
function Esperar([scriptblock]$que, [int]$segundos = 30) {
  $fin = (Get-Date).AddSeconds($segundos)
  while ((Get-Date) -lt $fin) { if (& $que) { return $true }; Start-Sleep -Milliseconds 200 }
  return $false
}
function Agentes { @(Get-Process nexus-agente -ErrorAction SilentlyContinue) }
function Vuelta([int]$n, [string]$como) { @(Registro 'nucleo' | Where-Object { $_ -match "VUELTA $n $como" }).Count -gt 0 }

New-Item -ItemType Directory -Force $destino, $compartida | Out-Null
Copy-Item (Join-Path $Programas 'nexus-supervisor.exe'), (Join-Path $Programas 'nexus-agente.exe'), (Join-Path $Programas 'nucleo_de_pruebas.exe') $destino
Set-Content -Path "$compartida\de-la-persona.txt" -Value 'diez bytes' -NoNewline -Encoding ascii
$yo = [Security.Principal.WindowsIdentity]::GetCurrent()
& icacls.exe $compartida /inheritance:r /grant "*$($yo.User.Value):(OI)(CI)F" | Out-Null

try {
  New-Service $nucleo -BinaryPathName "`"$destino\nucleo_de_pruebas.exe`"" -StartupType Manual | Out-Null
  Servicio config $nucleo obj= "NT SERVICE\$nucleo"
  Servicio privs $nucleo SeChangeNotifyPrivilege
  New-Service $supervisor -BinaryPathName "`"$destino\nexus-supervisor.exe`" --cuenta $($yo.User.Value)" -StartupType Manual | Out-Null

  # Las carpetas de los registros, como las dejara el instalador: de nadie mas que del
  # sistema, los administradores y, la suya, el nucleo.
  foreach ($cual in 'supervisor', 'nucleo') {
    New-Item -ItemType Directory -Force "$datos\$cual" | Out-Null
    & icacls.exe "$datos\$cual" /inheritance:r /grant '*S-1-5-18:(OI)(CI)F' '*S-1-5-32-544:(OI)(CI)F' | Out-Null
  }
  & icacls.exe "$datos\nucleo" /grant "NT SERVICE\${nucleo}:(OI)(CI)M" | Out-Null
  if ($LASTEXITCODE -ne 0) { throw 'icacls' }

  'El agente'
  Start-Service $supervisor
  Start-Sleep 2
  Comprobar ((Agentes).Count -eq 0) 'sin nucleo no hay agente'
  Start-Service $nucleo
  Comprobar (Esperar { Vuelta 1 '(BIEN|MAL)' }) 'el nucleo llega a usar el escritorio'
  Comprobar (Vuelta 1 'BIEN') 'pantalla, raton, portapapeles y archivos, desde el servicio'
  $a = Agentes
  Comprobar ($a.Count -eq 1) 'hay un agente, y solo uno'
  $de = (Get-CimInstance Win32_Process -Filter "ProcessId=$($a[0].Id)" | Invoke-CimMethod -MethodName GetOwnerSid).Sid
  Comprobar ($de -eq $yo.User.Value) 'y corre con la cuenta de la persona'

  'Si el agente se cae'
  Stop-Process -Id $a[0].Id -Force
  Comprobar (Esperar { Vuelta 2 'BIEN' }) 'sale otro y todo vuelve a funcionar'
  $b = Agentes
  Comprobar ($b.Count -eq 1 -and $b[0].Id -ne $a[0].Id) 'y sigue habiendo solo uno'

  'Si se para el nucleo'
  # Varias veces: el nucleo nuevo puede llegar antes de que el Supervisor suelte al viejo.
  foreach ($n in 2..4) {
    Restart-Service $nucleo
    Comprobar (Esperar { @(Registro 'nucleo' | Where-Object { $_ -match 'VUELTA 1 BIEN' }).Count -ge $n }) 'al volver, vuelve a tener agente'
  }
  Stop-Service $nucleo
  Comprobar (Esperar { (Agentes).Count -eq 0 } 10) 'sin nucleo el agente se va'

  'Si se cae el Supervisor'
  Start-Service $nucleo
  Comprobar (Esperar { (Agentes).Count -eq 1 }) 'hay agente otra vez'
  $s = (Get-CimInstance Win32_Service -Filter "Name='$supervisor'").ProcessId
  Stop-Process -Id $s -Force
  Comprobar (Esperar { (Agentes).Count -eq 0 } 10) 'el agente no le sobrevive'

  'Si la sesion es de otra persona'
  $cambio = @{ PathName = "`"$destino\nexus-supervisor.exe`" --cuenta S-1-5-21-1-2-3-1001" }
  Get-CimInstance Win32_Service -Filter "Name='$supervisor'" | Invoke-CimMethod -MethodName Change -Arguments $cambio | Out-Null
  Start-Service $supervisor
  Start-Sleep 4
  Comprobar ((Agentes).Count -eq 0) 'no se pone ningun agente en ella'
  Stop-Service $supervisor
  Comprobar ((Get-Service $supervisor).Status -eq 'Stopped') 'y el servicio para cuando se le pide'

  'Lo que puede cada uno'
  $suelto = Start-Process "$destino\nexus-supervisor.exe" "--cuenta $($yo.User.Value)" -Wait -PassThru -WindowStyle Hidden
  Comprobar ($suelto.ExitCode -ne 0) 'el Supervisor no corre si no lo arranca Windows'
} finally {
  '--- supervisor'; Registro 'supervisor'
  '--- nucleo'; Registro 'nucleo'
  '--- agente'; Get-Content "$env:LOCALAPPDATA\NexusRemote\agente.log" -Encoding UTF8 -ErrorAction SilentlyContinue | Select-Object -Last 30
  foreach ($s in $supervisor, $nucleo) {
    Stop-Service $s -Force -ErrorAction SilentlyContinue
    & sc.exe delete $s | Out-Null
  }
}
if ($script:mal) { "Fallan $($script:mal) comprobaciones."; exit 1 }
'Todo bien.'
