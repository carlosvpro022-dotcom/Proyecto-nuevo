# Prepara este PC para alojar el servidor de NEXUS REMOTE.
#
# Se ejecuta con configurar-servidor.bat y se puede repetir: propone lo que ya
# estaba. Lo que guarda queda en la carpeta "datos". El testigo de alta y el de
# DuckDNS se guardan cifrados con su cuenta de Windows (DPAPI).
param(
    [string]$Nombre,
    [int]$Puerto,
    # Sin preguntas, cortafuegos ni inicio automatico.
    [switch]$SoloArchivos
)
$ErrorActionPreference = 'Stop'
$datos = Join-Path $PSScriptRoot 'datos'
$ajustes = Join-Path $datos 'servidor.json'
New-Item -ItemType Directory -Force $datos | Out-Null

$previo = $null
if (Test-Path $ajustes) { $previo = Get-Content -Raw $ajustes | ConvertFrom-Json }

function Preguntar($texto, $porDefecto) {
    if ($porDefecto) { $texto = "$texto [$porDefecto]" }
    $respuesta = (Read-Host $texto).Trim()
    if ($respuesta) { $respuesta } else { $porDefecto }
}
function Confirmar($texto) { (Read-Host "$texto (s/n)").Trim() -match '^[sSyY]' }

# --- El nombre y el puerto --------------------------------------------------
if (-not $Nombre) {
    $anterior = $null
    if ($previo) { $anterior = $previo.nombre }
    $Nombre = Preguntar 'Nombre de su servidor, por ejemplo micasa.duckdns.org' $anterior
}
$Nombre = "$Nombre".Trim().ToLowerInvariant()
$etiqueta = '[a-z0-9]([a-z0-9-]*[a-z0-9])?'
if ($Nombre -notmatch "^$etiqueta(\.$etiqueta)*\.[a-z][a-z0-9-]*[a-z0-9]$") {
    Write-Host "'$Nombre' no es un nombre valido. Escribalo sin https:// ni barras." -ForegroundColor Red
    exit 1
}
# Con un nombre *.ts.net se llega por Tailscale, la red privada de sus dispositivos:
# no hay puertos que abrir y el cifrado lo pone Tailscale en lugar de Caddy.
$privado = $Nombre.EndsWith('.ts.net')
$tailscale = "$env:ProgramFiles\Tailscale\tailscale.exe"
if (-not (Test-Path $tailscale)) { $tailscale = 'tailscale' }
if (-not $Puerto) {
    $anterior = 51820
    if ($previo) { $anterior = $previo.puerto }
    $Puerto = [int](Preguntar 'Puerto UDP de la sesion' $anterior)
}
if ($Puerto -lt 1024 -or $Puerto -gt 65535) {
    Write-Host 'El puerto UDP tiene que estar entre 1024 y 65535.' -ForegroundColor Red
    exit 1
}
@{ nombre = $Nombre; puerto = $Puerto } | ConvertTo-Json | Set-Content -Encoding ASCII $ajustes

# --- Los secretos -----------------------------------------------------------
$archivoTestigo = Join-Path $datos 'testigo.dpapi'
if (Test-Path $archivoTestigo) {
    $seguro = Get-Content $archivoTestigo | ConvertTo-SecureString
    $testigo = (New-Object Net.NetworkCredential('', $seguro)).Password
} else {
    $bytes = New-Object byte[] 32
    [Security.Cryptography.RandomNumberGenerator]::Create().GetBytes($bytes)
    $testigo = [Convert]::ToBase64String($bytes)
    ConvertTo-SecureString $testigo -AsPlainText -Force | ConvertFrom-SecureString |
        Set-Content -Encoding ASCII $archivoTestigo
}
$archivoDuck = Join-Path $datos 'duckdns.dpapi'
if ($Nombre.EndsWith('.duckdns.org') -and -not $SoloArchivos) {
    Write-Host ''
    Write-Host 'Su token de DuckDNS (sale en duckdns.org al entrar) sirve para que el nombre'
    Write-Host 'siga a su casa cuando cambie la IP. Dejelo vacio para no cambiar lo que haya.'
    $duck = Read-Host 'Token de DuckDNS' -AsSecureString
    if ($duck.Length -gt 0) {
        $duck | ConvertFrom-SecureString | Set-Content -Encoding ASCII $archivoDuck
    }
}

# --- Caddy: el cifrado de cara a internet -----------------------------------
if (-not $privado) {
$politica = "default-src 'none'; script-src 'self'; style-src 'unsafe-inline'; " +
    "img-src 'self' data:; connect-src 'self' wss://$Nombre; base-uri 'none'; " +
    "form-action 'none'; frame-ancestors 'none'"
@"
# Lo escribe configurar-servidor.ps1. Los cambios a mano se pierden al repetirlo.
{
	admin off
}

$Nombre {
	encode zstd gzip
	header {
		Strict-Transport-Security "max-age=31536000"
		X-Frame-Options "DENY"
		-Server
	}
	# El servidor solo escucha en este PC: se llega a el unicamente por aqui.
	reverse_proxy 127.0.0.1:8443 {
		header_down Content-Security-Policy "$politica"
	}
}
"@ | Set-Content -Encoding ASCII (Join-Path $datos 'Caddyfile')
}

if (-not $SoloArchivos) {
    # --- La red privada, o el cortafuegos de Windows ------------------------
    Write-Host ''
    if ($privado) {
        # Queda guardado en Tailscale y vuelve solo al reiniciar. Si falta permiso,
        # Tailscale ensena el enlace para darlo y espera. El cortafuegos no se toca:
        # Tailscale ya deja entrar lo que llega por su red, y solo eso.
        & $tailscale serve --bg 8443
        if ($LASTEXITCODE -ne 0) { Write-Host 'Tailscale no quiso compartir el servidor.' -ForegroundColor Yellow }
    } elseif (Confirmar "Abrir en el cortafuegos de Windows los puertos TCP 80 y 443 y UDP $Puerto, solo para estos programas?") {
        $caddy = (Join-Path $PSScriptRoot 'caddy.exe').Replace("'", "''")
        $app = (Join-Path $PSScriptRoot 'nexus-host.exe').Replace("'", "''")
        $orden = @"
`$ErrorActionPreference = 'Stop'
Get-NetFirewallRule -Group 'NEXUS REMOTE' -ErrorAction SilentlyContinue | Remove-NetFirewallRule
New-NetFirewallRule -Group 'NEXUS REMOTE' -DisplayName 'NEXUS REMOTE: servidor' -Direction Inbound -Action Allow -Protocol TCP -LocalPort 80,443 -Program '$caddy' | Out-Null
New-NetFirewallRule -Group 'NEXUS REMOTE' -DisplayName 'NEXUS REMOTE: sesion' -Direction Inbound -Action Allow -Protocol UDP -LocalPort $Puerto -Program '$app' | Out-Null
"@
        $codificada = [Convert]::ToBase64String([Text.Encoding]::Unicode.GetBytes($orden))
        try {
            $p = Start-Process powershell -Verb RunAs -Wait -PassThru -WindowStyle Hidden `
                -ArgumentList '-NoProfile', '-EncodedCommand', $codificada
            if ($p.ExitCode -ne 0) { throw 'la orden fallo' }
            Write-Host 'Cortafuegos listo.' -ForegroundColor Green
        } catch {
            Write-Host 'No se cambio el cortafuegos. Sin esas reglas no se entra desde fuera.' -ForegroundColor Yellow
        }
    }

    # --- Que siga disponible ------------------------------------------------
    if (Confirmar 'Evitar que el PC se suspenda mientras este enchufado?') {
        powercfg /change standby-timeout-ac 0
    }
    $acceso = Join-Path ([Environment]::GetFolderPath('Startup')) 'NEXUS REMOTE servidor.lnk'
    if (Confirmar 'Arrancar el servidor cuando inicie sesion en Windows?') {
        $shell = New-Object -ComObject WScript.Shell
        $enlace = $shell.CreateShortcut($acceso)
        $enlace.TargetPath = Join-Path $PSScriptRoot 'iniciar-servidor.bat'
        $enlace.WorkingDirectory = $PSScriptRoot
        $enlace.Save()
        Write-Host 'Hecho. Se ve y se quita en Administrador de tareas, Aplicaciones de arranque.'
    } elseif (Test-Path $acceso) {
        Remove-Item $acceso
        Write-Host 'Quitado del arranque.'
    }
}

Write-Host ''
if ($privado) {
    Write-Host 'EN EL ROUTER no hay que tocar nada.' -ForegroundColor Cyan
} else {
    Write-Host 'EN EL ROUTER, reenvie estos puertos a este PC:' -ForegroundColor Cyan
    Write-Host "  TCP 80     TCP 443     UDP $Puerto"
}
Write-Host ''
Write-Host 'EN LA APLICACION, pantalla Configuracion:' -ForegroundColor Cyan
Write-Host '  URL del servidor:    ws://127.0.0.1:8443/v1/signaling'
Write-Host "  Puerto UDP:          $Puerto"
Write-Host "  Direccion publica:   $Nombre"
Write-Host ''
Write-Host 'Testigo de alta, para la primera vez que pulse "Empezar a atender":'
Write-Host "  $testigo"
Write-Host ''
Write-Host 'Ahora abra iniciar-servidor.bat.'
