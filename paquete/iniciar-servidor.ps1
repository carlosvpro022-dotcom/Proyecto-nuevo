# Mantiene en marcha el servidor de NEXUS REMOTE en este PC.
#
# Vigila dos programas, el servidor y Caddy, y los vuelve a levantar si se caen. Con
# Tailscale (un nombre *.ts.net) solo el servidor: Caddy no hace falta.
# Con DuckDNS, avisa ademas de la IP de casa cada cinco minutos. Todo ocurre en
# esta ventana: cerrarla lo detiene, y si algo la mata de golpe, tambien.
param([switch]$SinAplicacion)
$ErrorActionPreference = 'Stop'
$datos = Join-Path $PSScriptRoot 'datos'
if (-not (Test-Path (Join-Path $datos 'servidor.json'))) {
    Write-Host 'Primero hay que ejecutar configurar-servidor.bat.' -ForegroundColor Red
    exit 1
}
$ajustes = Get-Content -Raw (Join-Path $datos 'servidor.json') | ConvertFrom-Json
[Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12

function Decir($texto, $color = 'Gray') {
    Write-Host ('{0:HH:mm:ss}  {1}' -f (Get-Date), $texto) -ForegroundColor $color
}
function LeerSecreto($archivo) {
    $seguro = Get-Content (Join-Path $datos $archivo) | ConvertTo-SecureString
    (New-Object Net.NetworkCredential('', $seguro)).Password
}
# Ata un programa a esta ventana: Windows lo cierra cuando ella desaparece, sea
# como sea. Sin esto, matarla desde el Administrador de tareas dejaria el
# servidor abierto a Internet y sin ninguna ventana que cerrar.
$script:atadura = $null
function Atar($proceso) {
    if ($env:OS -ne 'Windows_NT') { return }
    try {
        if (-not $script:atadura) {
            Add-Type -Namespace Nexus -Name Trabajo -MemberDefinition @'
[DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
public static extern IntPtr CreateJobObject(IntPtr seguridad, string nombre);
[DllImport("kernel32.dll", SetLastError = true)]
public static extern bool SetInformationJobObject(IntPtr trabajo, int clase, byte[] datos, uint largo);
[DllImport("kernel32.dll", SetLastError = true)]
public static extern bool AssignProcessToJobObject(IntPtr trabajo, IntPtr proceso);
'@
            $trabajo = [Nexus.Trabajo]::CreateJobObject([IntPtr]::Zero, $null)
            # JOBOBJECT_EXTENDED_LIMIT_INFORMATION con un solo ajuste, en el
            # octeto 16: JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE.
            $limites = New-Object byte[] $(if ([IntPtr]::Size -eq 8) { 144 } else { 112 })
            [BitConverter]::GetBytes([uint32]0x2000).CopyTo($limites, 16)
            if (-not [Nexus.Trabajo]::SetInformationJobObject($trabajo, 9, $limites, $limites.Length)) {
                throw 'Windows no admitio el ajuste'
            }
            $script:atadura = $trabajo
        }
        if (-not [Nexus.Trabajo]::AssignProcessToJobObject($script:atadura, $proceso.Handle)) {
            throw 'Windows no admitio el programa'
        }
    } catch {
        # Funciona igual; solo se pierde la red de seguridad, y se dice.
        Decir "Si esta ventana se cierra a la fuerza, puede quedar algo en marcha: $_" 'Yellow'
    }
}
function Lanzar($nombre, $programa, $argumentos) {
    $opciones = @{
        FilePath = Join-Path $PSScriptRoot $programa
        WorkingDirectory = $PSScriptRoot
        NoNewWindow = $true
        PassThru = $true
        RedirectStandardOutput = Join-Path $datos "$nombre.log"
        RedirectStandardError = Join-Path $datos "$nombre.err.log"
    }
    if ($argumentos) { $opciones.ArgumentList = $argumentos }
    $p = Start-Process @opciones
    # Sin leer el identificador ahora, Windows PowerShell pierde el resultado.
    $null = $p.Handle
    Atar $p
    Decir "$nombre en marcha" 'Green'
    $p
}
function LanzarServidor {
    $entorno = @{
        NEXUS_BIND_ADDRESS = '127.0.0.1:8443'
        NEXUS_PUBLIC_URL = "wss://$($ajustes.nombre)/v1/signaling"
        NEXUS_ALLOW_NO_RELAY = 'true'
        # Al servidor solo se llega desde este PC, y desde fuera a traves de
        # Caddy o de Tailscale, que es quien sabe de donde viene cada conexion.
        NEXUS_TRUST_PROXY_HEADER = 'true'
        NEXUS_WEB_ROOT = Join-Path $PSScriptRoot 'web'
        NEXUS_HOSTS_FILE = Join-Path $datos 'hosts.json'
        NEXUS_HOST_ENROLLMENT_TOKEN = LeerSecreto 'testigo.dpapi'
        NO_COLOR = '1'
    }
    try {
        foreach ($k in $entorno.Keys) { [Environment]::SetEnvironmentVariable($k, $entorno[$k]) }
        Lanzar 'servidor' 'nexus-signaling.exe'
    } finally {
        # Que ningun otro programa que salga de aqui herede el testigo.
        foreach ($k in $entorno.Keys) { [Environment]::SetEnvironmentVariable($k, $null) }
    }
}
# Con Tailscale se entra solo desde los dispositivos del propietario. Si alguien activa
# "Funnel", el mismo servidor pasa a verse desde todo Internet: no se arranca asi.
function RevisarTailscale {
    $programa = "$env:ProgramFiles\Tailscale\tailscale.exe"
    if (-not (Test-Path $programa)) { $programa = 'tailscale' }
    $estado = ''
    try { $estado = & $programa serve status --json | Out-String } catch { }
    if ($estado -match '"AllowFunnel"\s*:\s*\{[^}]*true') {
        Write-Host 'Tailscale tiene activado "Funnel": este servidor se veria desde todo Internet.' -ForegroundColor Red
        Write-Host 'Quitelo con:  tailscale funnel --https=443 off   y vuelva a probar.' -ForegroundColor Red
        exit 1
    }
    if (-not $estado.Contains('127.0.0.1:8443')) {
        Decir 'Tailscale no comparte este servidor: vuelva a ejecutar configurar-servidor.bat.' 'Yellow'
    }
}
function LanzarCaddy {
    Lanzar 'caddy' 'caddy.exe' @('run', '--adapter', 'caddyfile', '--config', 'datos/Caddyfile')
}
function AvisarDuckDns {
    $subdominio = $ajustes.nombre.Substring(0, $ajustes.nombre.Length - '.duckdns.org'.Length)
    try {
        $token = LeerSecreto 'duckdns.dpapi'
        $r = Invoke-WebRequest -UseBasicParsing -TimeoutSec 20 `
            "https://www.duckdns.org/update?domains=$subdominio&token=$token&ip="
        $contenido = $r.Content
        if ($contenido -is [byte[]]) { $contenido = [Text.Encoding]::ASCII.GetString($contenido) }
        if ($contenido.Trim() -eq 'OK') { return $true }
        Decir 'DuckDNS no acepto el aviso: revise el nombre y el token.' 'Yellow'
    } catch {
        # El error no se ensena entero: la direccion lleva el token.
        Decir 'No se pudo hablar con DuckDNS; se reintenta en cinco minutos.' 'Yellow'
    }
    $false
}

# Dos servidores a la vez se pisarian: el de prueba (iniciar.bat) usa el mismo puerto.
$ocupado = New-Object Net.Sockets.TcpClient
try {
    $ocupado.Connect('127.0.0.1', 8443)
    Write-Host 'Ya hay un servidor en marcha en este PC. Cierre su ventana negra y vuelva a probar.' -ForegroundColor Red
    exit 1
} catch [Management.Automation.MethodInvocationException] {
    # Nadie contesta en el puerto: esta libre.
} finally { $ocupado.Close() }

$lanzadores = [ordered]@{ servidor = ${function:LanzarServidor} }
if ($ajustes.nombre.EndsWith('.ts.net')) { RevisarTailscale }
else { $lanzadores['caddy'] = ${function:LanzarCaddy} }
$procesos = @{}
$desde = @{}
$duck = $ajustes.nombre.EndsWith('.duckdns.org') -and (Test-Path (Join-Path $datos 'duckdns.dpapi'))
$proximoAviso = Get-Date
$avisado = $false

Write-Host "NEXUS REMOTE: servidor en https://$($ajustes.nombre)" -ForegroundColor Cyan
Write-Host 'Deje esta ventana abierta. Cerrarla detiene el servidor.'
Write-Host ''
try {
    foreach ($nombre in $lanzadores.Keys) {
        $procesos[$nombre] = & $lanzadores[$nombre]
        $desde[$nombre] = Get-Date
    }
    if (-not $SinAplicacion -and -not (Get-Process nexus-host -ErrorAction SilentlyContinue)) {
        Start-Process (Join-Path $PSScriptRoot 'nexus-host.exe')
    }
    while ($true) {
        if ($duck -and (Get-Date) -ge $proximoAviso) {
            $bien = AvisarDuckDns
            if ($bien -and -not $avisado) { Decir 'DuckDNS al dia' 'Green' }
            $avisado = $bien
            $proximoAviso = (Get-Date).AddMinutes(5)
        }
        Start-Sleep -Seconds 2
        foreach ($nombre in $lanzadores.Keys) {
            if (-not $procesos[$nombre].HasExited) { continue }
            Decir "$nombre se ha detenido. Lo ultimo que dijo:" 'Yellow'
            foreach ($log in "$nombre.log", "$nombre.err.log") {
                Get-Content (Join-Path $datos $log) -Tail 4 | ForEach-Object { Write-Host "    $_" }
            }
            # Si cae nada mas arrancar, insistir enseguida no lo arregla.
            if (((Get-Date) - $desde[$nombre]).TotalSeconds -lt 30) { Start-Sleep -Seconds 15 }
            $procesos[$nombre] = & $lanzadores[$nombre]
            $desde[$nombre] = Get-Date
        }
    }
} finally {
    foreach ($p in $procesos.Values) {
        if ($p -and -not $p.HasExited) { Stop-Process -Id $p.Id -ErrorAction SilentlyContinue }
    }
}
