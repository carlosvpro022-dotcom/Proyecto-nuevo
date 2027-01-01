# Comprueba, pieza a pieza, si se puede llegar a este servidor desde internet.
# No cambia nada. Pregunta su IP publica a api.ipify.org.
param([string]$IpDelRouter)
$ErrorActionPreference = 'Stop'
[Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12
$ajustes = Get-Content -Raw (Join-Path (Join-Path $PSScriptRoot 'datos') 'servidor.json') | ConvertFrom-Json

function Bien($t) { Write-Host "  BIEN   $t" -ForegroundColor Green }
function Mal($t) { Write-Host "  MAL    $t" -ForegroundColor Red }
function Duda($t) { Write-Host "  DUDA   $t" -ForegroundColor Yellow }

Write-Host '1. El servidor, dentro de este PC'
try {
    $null = Invoke-WebRequest -UseBasicParsing -TimeoutSec 5 'http://127.0.0.1:8443/health'
    Bien 'contesta'
} catch { Mal 'no contesta. Abra iniciar-servidor.bat y dejelo abierto' }

if ($ajustes.nombre.EndsWith('.ts.net')) {
    $tailscale = "$env:ProgramFiles\Tailscale\tailscale.exe"
    if (-not (Test-Path $tailscale)) { $tailscale = 'tailscale' }
    Write-Host '2. La red privada (Tailscale)'
    $estado = ''
    try { $estado = & $tailscale serve status --json | Out-String } catch { }
    if ($estado -match '"AllowFunnel"\s*:\s*\{[^}]*true') { Mal '"Funnel" esta activado: se ve desde todo Internet' }
    elseif ($estado.Contains('127.0.0.1:8443')) { Bien 'comparte el servidor solo con sus dispositivos' }
    else { Mal 'no comparte el servidor. Ejecute configurar-servidor.bat' }
    Write-Host '3. La pagina segura'
    try {
        $null = Invoke-WebRequest -UseBasicParsing -TimeoutSec 60 "https://$($ajustes.nombre)/health"
        Bien 'contesta con certificado valido'
    } catch { Mal 'no contesta. La primera vez el certificado puede tardar un minuto' }
    Write-Host '4. Desde el telefono, con Tailscale encendido y sin WiFi, abra:'
    Write-Host "      https://$($ajustes.nombre)/health"
    exit
}

Write-Host '2. Su IP publica'
$publica = $null
try {
    $publica = "$((Invoke-WebRequest -UseBasicParsing -TimeoutSec 10 'https://api.ipify.org').Content)".Trim()
    Bien $publica
} catch { Duda 'no se pudo averiguar' }

Write-Host '3. Su operador'
if (-not $IpDelRouter) {
    Write-Host '   Busque en la pagina de su router la "IP WAN" o "IP de internet".'
    $IpDelRouter = (Read-Host '   Escribala aqui (o vacio para saltarlo)').Trim()
}
if (-not $IpDelRouter) {
    Duda 'sin comprobar'
} elseif ($IpDelRouter -match '^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.)') {
    Mal 'su router no tiene IP publica. O hay otro router delante, o su operador la comparte'
    Write-Host '         entre clientes (CGNAT). Pidale una IP publica; sin ella esto no puede funcionar.'
} elseif (-not $publica) {
    Duda 'no se pudo comparar'
} elseif ($IpDelRouter -eq $publica) {
    Bien 'su IP es suya: se pueden abrir puertos'
} else {
    Duda "no coincide con $publica. Mirelo otra vez, o pregunte a su operador"
}

Write-Host "4. El nombre $($ajustes.nombre)"
try {
    $ips = @([Net.Dns]::GetHostAddresses($ajustes.nombre) |
        Where-Object { $_.AddressFamily -eq 'InterNetwork' } | ForEach-Object { "$_" })
    if ($publica -and $ips -contains $publica) { Bien "apunta a $publica" }
    else { Mal "apunta a '$($ips -join ', ')', y su IP es '$publica'" }
} catch { Mal 'no existe todavia. Creelo en duckdns.org' }

Write-Host '5. La pagina segura, pidiendola desde este PC'
try {
    $null = Invoke-WebRequest -UseBasicParsing -TimeoutSec 15 "https://$($ajustes.nombre)/health"
    Bien 'contesta con certificado valido'
} catch {
    Duda 'no contesta desde aqui. Algunos routers no dejan llamarse a si mismos: decide el paso 6'
}

Write-Host '6. Desde fuera, que es lo que cuenta'
Write-Host '   Con el telefono en DATOS MOVILES, sin WiFi, abra:'
Write-Host "      https://$($ajustes.nombre)/health"
Write-Host '   Si sale "status":"ok", los puertos TCP llegan. Si no, mire datos\caddy.err.log'
Write-Host "   El UDP $($ajustes.puerto) solo se comprueba abriendo una sesion."
