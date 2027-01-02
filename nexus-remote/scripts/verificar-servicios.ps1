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
$instalado = Join-Path $env:ProgramFiles 'NexusRemote'
$paquete = (Resolve-Path $Programas).Path
$tailscale = Join-Path $env:ProgramFiles 'Tailscale'
$entrada = 'NexusRemoteEntrada'
$inicio = Join-Path ([Environment]::GetFolderPath('Startup')) 'NEXUS REMOTE servidor.lnk'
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
function Orden([string]$servicio, [string]$linea) {
  $cambio = Get-CimInstance Win32_Service -Filter "Name='$servicio'" | Invoke-CimMethod -MethodName Change -Arguments @{ PathName = $linea }
  if ($cambio.ReturnValue -ne 0) { throw "no se puede cambiar $servicio" }
}
function Pedir { (& "$destino\pedir.exe" @args) -join '' }
# Lo que escribe va a un archivo: lo que un programa pone como error haria parar el guion.
function Instalador([string]$que, [string]$desde = $paquete) {
  $p = Start-Process "$desde\nexus-instalador.exe" $que -Wait -PassThru -WindowStyle Hidden -RedirectStandardOutput "$destino\salida.txt" -RedirectStandardError "$destino\error.txt"
  $script:dicho = (Get-Content "$destino\salida.txt", "$destino\error.txt" -Encoding UTF8) -join "`n"
  $script:dicho -split "`n" | ForEach-Object { "       | $_" }
  $script:codigo = $p.ExitCode
}
function Entrar([string]$ruta, [hashtable]$con = @{}) {
  try { (Invoke-WebRequest -UseBasicParsing "http://127.0.0.1:8443$ruta" -Headers $con -TimeoutSec 5).StatusCode }
  catch { if ($_.Exception.Response) { [int]$_.Exception.Response.StatusCode } else { 0 } }
}
function Hay([string]$servicio) { [bool](Get-Service $servicio -ErrorAction SilentlyContinue) }
function Agentes { @(Get-Process nexus-agente -ErrorAction SilentlyContinue) }
function Vuelta([int]$n, [string]$como) { @(Registro 'nucleo' | Where-Object { $_ -match "VUELTA $n $como" }).Count -gt 0 }

New-Item -ItemType Directory -Force $destino, $compartida | Out-Null
foreach ($programa in 'nexus-supervisor', 'nexus-agente', 'nucleo_de_pruebas', 'pedir', 'casa_usada') {
  Copy-Item (Join-Path $Programas "$programa.exe") $destino
}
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
  Orden $supervisor "`"$destino\nexus-supervisor.exe`" --cuenta S-1-5-21-1-2-3-1001"
  Start-Service $supervisor
  Start-Sleep 4
  Comprobar ((Agentes).Count -eq 0) 'no se pone ningun agente en ella'
  Stop-Service $supervisor
  Comprobar ((Get-Service $supervisor).Status -eq 'Stopped') 'y el servicio para cuando se le pide'

  'Lo que puede cada uno'
  $suelto = Start-Process "$destino\nexus-supervisor.exe" "--cuenta $($yo.User.Value)" -Wait -PassThru -WindowStyle Hidden
  Comprobar ($suelto.ExitCode -ne 0) 'el Supervisor no corre si no lo arranca Windows'

  '--- supervisor'; Registro 'supervisor'
  '--- nucleo de pruebas'; Registro 'nucleo'
  foreach ($s in $supervisor, $nucleo) { Stop-Service $s; Servicio delete $s }
  Remove-Item $datos -Recurse -Force

  'Instalar en un PC que ya se usaba'
  $casa = @(& "$destino\casa_usada.exe" sembrar)
  Comprobar ($casa.Count -eq 3) 'hay un equipo con dos dispositivos'
  # Tailscale, de mentira: aqui no lo hay. Y el servidor de antes, que se abria solo.
  New-Item -ItemType Directory -Force $tailscale, "$paquete\web" | Out-Null
  Copy-Item (Join-Path $Programas 'tailscale_de_mentira.exe') "$tailscale\tailscale.exe"
  Set-Content "$paquete\web\index.html" '<!doctype html><title>la pagina</title>' -Encoding ascii
  Set-Content $inicio 'acceso directo' -Encoding ascii
  New-Item "$tailscale\funnel" -ItemType File | Out-Null
  Instalador instalar
  Comprobar ($codigo -ne 0 -and $dicho -like '*Funnel*' -and -not (Hay $nucleo)) 'con Funnel abierto no instala'
  Remove-Item "$tailscale\funnel"
  $ocupa = [Net.Sockets.TcpListener]::new([Net.IPAddress]::Loopback, 8443); $ocupa.Start()
  Instalador instalar
  Comprobar ($codigo -ne 0 -and $dicho -like '*ya hay un servidor*' -and -not (Hay $nucleo)) 'ni con el servidor de antes en marcha'
  $ocupa.Stop()
  # Una carpeta que otro preparo antes en ProgramData: no se usa, y no queda nada a medias.
  New-Item -ItemType Directory $datos | Out-Null
  & icacls.exe $datos /setowner "*$($yo.User.Value)" | Out-Null
  Instalador instalar
  Comprobar ($codigo -ne 0 -and $dicho -like '*no es nuestra*') 'no se fia de una carpeta que no hizo'
  Comprobar (-not (Hay $nucleo) -and -not (Hay $supervisor) -and -not (Test-Path $instalado) -and (Test-Path $datos)) 'y no deja nada a medias ni toca la carpeta'
  Remove-Item $datos -Recurse -Force

  Instalador instalar
  Comprobar ($codigo -eq 0) 'instala'
  Comprobar ($dicho -like '*FALTA UN PASO*') 'y avisa de que no atiende, porque no se le habia dicho'
  Comprobar (Esperar { (Agentes).Count -eq 1 }) 'tiene agente'
  $antes = Pedir host_summary | ConvertFrom-Json
  Comprobar ($antes.device_id -eq $casa[0]) 'es el mismo equipo'
  Comprobar ($antes.active_devices -eq 2) 'con los mismos dispositivos'
  Comprobar ($antes.key_protected) 'y su clave esta cifrada'
  $s = Get-CimInstance Win32_Service -Filter "Name='$nucleo'"
  Comprobar ($s.StartName -eq "NT SERVICE\$nucleo" -and $s.StartMode -eq 'Auto') 'el nucleo arranca con Windows, con su cuenta'
  Comprobar ("$(& sc.exe qprivs $nucleo)" -notmatch 'Se(?!ChangeNotify)\w+Privilege') 'y sin privilegios'
  $permisos = (Get-Acl "$datos\nucleo").Access.IdentityReference.Value
  Comprobar (-not ($permisos -match 'Users|Everyone|Authenticated')) 'su carpeta no es de nadie mas'
  Comprobar (-not ((Get-Acl "$instalado\nexus-nucleo.exe").Access | Where-Object { $_.IdentityReference -match 'Users' -and $_.FileSystemRights -match 'Write|Modify|FullControl' })) 'y los programas solo los cambia un administrador'
  $regla = @(Get-NetFirewallRule -DisplayName 'NEXUS REMOTE - servicio')
  $de = ($regla | Get-NetFirewallApplicationFilter).Program
  Comprobar ($regla.Count -eq 1 -and $regla[0].Profile -eq 'Private' -and $de -eq "$instalado\nexus-nucleo.exe") 'el cortafuegos solo se abre en redes privadas y para el nucleo'
  $pid1 = (Get-CimInstance Win32_Service -Filter "Name='$nucleo'").ProcessId
  Stop-Process -Id $pid1 -Force
  Comprobar (Esperar { $p = (Get-CimInstance Win32_Service -Filter "Name='$nucleo'").ProcessId; $p -and $p -ne $pid1 }) 'si el nucleo se cae, Windows lo levanta'
  Comprobar (Esperar { (Pedir host_summary) -like '{*' }) 'y vuelve a contestar'

  'La entrada'
  Comprobar (Esperar { (Entrar '/health') -eq 200 }) 'atiende en este equipo'
  Comprobar ((Entrar '/') -eq 200) 'y da la pagina'
  Comprobar ((Entrar '/' @{ 'X-Forwarded-For' = '100.64.0.2'; 'Tailscale-User-Login' = 'persona@example.com' }) -eq 200) 'a un dispositivo de la red privada tambien'
  Comprobar ((Entrar '/' @{ 'X-Forwarded-For' = '203.0.113.9' }) -eq 403) 'a uno de Internet, no'
  Comprobar ((Entrar '/' @{ 'X-Forwarded-For' = '203.0.113.9'; 'Tailscale-Funnel-Request' = '?1' }) -eq 403) 'ni por Funnel'
  $escucha = @((Get-NetTCPConnection -LocalPort 8443 -State Listen).LocalAddress)
  Comprobar ($escucha.Count -eq 1 -and $escucha[0] -eq '127.0.0.1') 'solo escucha en este equipo'
  $s = Get-CimInstance Win32_Service -Filter "Name='$entrada'"
  Comprobar ($s.StartName -eq "NT SERVICE\$entrada" -and $s.StartMode -eq 'Auto') 'tiene su propia cuenta'
  Comprobar ("$(& sc.exe qprivs $entrada)" -notmatch 'Se(?!ChangeNotify)\w+Privilege') 'sin privilegios'
  $de = (Get-Acl "$datos\nucleo").Access.IdentityReference.Value
  Comprobar (-not ($de -match $entrada)) 'y no puede leer lo del nucleo'
  Comprobar ((Get-Content "$tailscale\pedido.txt") -contains 'serve --bg 8443') 'se comparte por Tailscale'
  Comprobar (-not (Test-Path $inicio)) 'el servidor de antes ya no se abre solo'
  Comprobar ($antes.signaling_url -eq 'ws://127.0.0.1:8443/v1/signaling') 'el nucleo sabe llegar a ella'
  Comprobar ((Pedir start_host "{'enrollmentToken':null}") -like '{*') 'se le dice que atienda'
  Comprobar (Esperar { (Pedir runtime_status | ConvertFrom-Json).available }) 'y la entrada lo reconoce sin testigo'
  Pedir stop_host | Out-Null

  'Lo que puede pedir la ventana'
  $servidor = "{'url':'wss://nexus.invalid/v1/signaling'}"
  $no = Pedir --por-la-de-la-persona set_signaling_url $servidor
  Comprobar ($no -like 'NO needs_admin*') 'sin ser administrador no se puede dar acceso'
  Comprobar ((Pedir --por-la-de-la-persona host_summary) -like '{*') 'pero si mirar'
  Comprobar ((Pedir set_signaling_url $servidor) -eq 'null') 'un administrador si puede'
  $carpetas = "{'folders':[{'label':'Prueba','path':'C:/Users/Public/nexus-prueba','writable':false}]}"
  Comprobar ((Pedir set_shared_folders $carpetas) -eq 'null') 'comparte una carpeta que el servicio no ve'
  Comprobar ((Pedir set_shared_folders $carpetas.Replace('nexus-prueba', 'no-existe')) -like 'NO invalid_input*') 'y no una que no existe'
  $enlace = Pedir open_pairing "{'profile':'standard','unattendedAccess':false}" | ConvertFrom-Json
  Comprobar ($enlace.link -like 'https://nexus.invalid/*') 'abre un emparejamiento'
  Comprobar ((Pedir set_attend_on_open "{'attend':true}") -eq 'null') 'se le dice que atienda al arrancar'

  Restart-Service $nucleo
  $despues = Pedir host_summary | ConvertFrom-Json
  Comprobar ($despues.device_id -eq $antes.device_id) 'al reiniciarlo es el mismo equipo'
  Comprobar ($despues.signaling_url -eq 'wss://nexus.invalid/v1/signaling') 'y recuerda su configuracion'
  Comprobar (Esperar { (Pedir runtime_status | ConvertFrom-Json).running } 10) 'y atiende solo'
  Comprobar ((Pedir current_pairing) -eq 'null') 'sin el emparejamiento que habia abierto'
  Comprobar (Esperar { (Agentes).Count -eq 1 }) 'y vuelve a tener agente'
  Stop-Service $nucleo
  Comprobar ((Pedir host_summary) -like 'NO service*') 'parado, la ventana lo dice'
  Start-Service $nucleo

  'Actualizar'
  $uno = (Pedir list_devices | ConvertFrom-Json) | Where-Object { $_.name -eq 'Telefono' }
  Pedir revoke_device "{'deviceId':'$($uno.id)'}" | Out-Null
  Comprobar ((Pedir host_summary | ConvertFrom-Json).active_devices -eq 1) 'se quita un dispositivo'
  Instalador instalar
  $nuevo = Pedir host_summary | ConvertFrom-Json
  Comprobar ($codigo -eq 0 -and $nuevo.device_id -eq $casa[0]) 'se instala encima, y sigue siendo el mismo'
  Comprobar ($nuevo.active_devices -eq 1) 'el dispositivo quitado no vuelve'
  Comprobar ($dicho -like '*Listo*' -and $dicho -notlike '*FALTA UN PASO*') 'y ya atiende: no avisa de nada'
  $roto = "$destino\roto"
  New-Item -ItemType Directory $roto | Out-Null
  Copy-Item "$paquete\*.exe", "$paquete\web" $roto -Recurse
  Copy-Item "$env:SystemRoot\System32\whoami.exe" "$roto\nexus-nucleo.exe"
  Instalador instalar $roto
  Comprobar ($codigo -ne 0 -and $dicho -like '*Todo queda como estaba*') 'si la version nueva no va, lo dice'
  Comprobar (Esperar { (Pedir host_summary) -like '{*' } 10) 'y sigue la de antes'
  Comprobar (Esperar { (Agentes).Count -eq 1 }) 'con su agente'
  Comprobar (-not (Get-ChildItem $instalado | Where-Object { $_.Name -match 'nuevo|anterior' })) 'sin restos'

  'Quitar'
  $registroDelNucleo = Registro 'nucleo'; $registroDeLaEntrada = Registro 'entrada'
  Instalador quitar $instalado
  Comprobar ($codigo -eq 0) 'se quita, desde donde se instalo'
  Comprobar (-not (Hay $nucleo) -and -not (Hay $supervisor) -and -not (Hay $entrada)) 'sin servicios'
  Comprobar (Test-Path $inicio) 'el servidor de antes vuelve a abrirse solo'
  Comprobar ((Agentes).Count -eq 0 -and -not (Test-Path $instalado) -and -not (Test-Path $datos)) 'sin procesos ni carpetas'
  Comprobar (-not (Get-NetFirewallRule -DisplayName 'NEXUS REMOTE - servicio' -ErrorAction SilentlyContinue)) 'sin regla en el cortafuegos'
  $vuelta = @(& "$destino\casa_usada.exe" ver)
  Comprobar ($vuelta[0] -eq $casa[0]) 'la aplicacion vuelve a ser el mismo equipo'
  Comprobar ($vuelta -contains 'Tableta True' -and $vuelta -contains 'Telefono False') 'y lo que se quito sigue quitado'
} finally {
  '--- supervisor'; Registro 'supervisor'
  '--- nucleo'; if ($registroDelNucleo) { $registroDelNucleo } else { Registro 'nucleo' }
  '--- entrada'; if ($registroDeLaEntrada) { $registroDeLaEntrada } else { Registro 'entrada' }
  '--- agente'; Get-Content "$env:LOCALAPPDATA\NexusRemote\agente.log" -Encoding UTF8 -ErrorAction SilentlyContinue | Select-Object -Last 30
  foreach ($s in $supervisor, $nucleo, $entrada) {
    Stop-Service $s -Force -ErrorAction SilentlyContinue
    & sc.exe delete $s | Out-Null
  }
}
if ($script:mal) { "Fallan $($script:mal) comprobaciones."; exit 1 }
'Todo bien.'
exit 0
