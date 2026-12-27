# Comprueba en Windows PowerShell 5.1 los guiones del servidor en casa, con el
# cortafuegos, el cifrado de Windows y el inicio automatico de verdad.
#
# Cambia el equipo (cortafuegos, inicio, archivo hosts): es para una maquina de
# usar y tirar, como las de GitHub.
param([string]$Paquete, [string]$Capturas)
$ErrorActionPreference = 'Stop'
if (-not $env:GITHUB_ACTIONS) { throw 'Esto cambia el equipo: solo se ejecuta en GitHub Actions.' }

$script:fallos = 0
function Comprobar($bien, $texto) {
    if ($bien) { Write-Host "  ok   $texto" }
    else { Write-Host "::error::$texto"; $script:fallos++ }
}
function Hasta([scriptblock]$condicion, $segundos = 30) {
    $limite = (Get-Date).AddSeconds($segundos)
    while ((Get-Date) -lt $limite) {
        try { if (& $condicion) { return $true } } catch { }
        Start-Sleep -Milliseconds 300
    }
    $false
}
# Cierra una ventana como lo hace su aspa. En Windows 11 y Server 2025 la ventana
# no es del programa sino de Windows Terminal, y CloseMainWindow no hace nada: hay
# que buscarla entre las que no estaban antes.
Add-Type -Namespace Prueba -Name Ventanas -MemberDefinition @'
public delegate bool Cada(IntPtr h, IntPtr l);
[DllImport("user32.dll")] static extern bool EnumWindows(Cada f, IntPtr l);
[DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern int GetClassName(IntPtr h, System.Text.StringBuilder s, int n);
[DllImport("user32.dll")] public static extern bool PostMessage(IntPtr h, uint m, IntPtr w, IntPtr l);
public static IntPtr[] Consolas() {
    var r = new System.Collections.Generic.List<IntPtr>();
    EnumWindows((h, l) => {
        var s = new System.Text.StringBuilder(100);
        GetClassName(h, s, 100);
        if (s.ToString() == "ConsoleWindowClass" || s.ToString() == "CASCADIA_HOSTING_WINDOW_CLASS") r.Add(h);
        return true;
    }, IntPtr.Zero);
    return r.ToArray();
}
'@
function AbrirVentana {
    $script:previas = [Prueba.Ventanas]::Consolas()
    Start-Process powershell -PassThru -ArgumentList '-NoProfile', '-ExecutionPolicy', 'Bypass',
        '-File', "`"$carpeta\iniciar-servidor.ps1`"", '-SinAplicacion'
}
function CerrarVentana {
    $suya = @([Prueba.Ventanas]::Consolas() | Where-Object { $script:previas -notcontains $_ })
    foreach ($h in $suya) { $null = [Prueba.Ventanas]::PostMessage($h, 0x10, [IntPtr]::Zero, [IntPtr]::Zero) }
    $suya.Count
}
$parado = { -not (Get-Process nexus-signaling, caddy -ErrorAction SilentlyContinue) }
$sano = { (Invoke-WebRequest -UseBasicParsing -TimeoutSec 3 'http://127.0.0.1:8443/health').StatusCode -eq 200 }

New-Item -ItemType Directory -Force $Capturas | Out-Null
# Con un espacio, como en "Mis cosas": es donde fallan los guiones.
$carpeta = Join-Path $env:RUNNER_TEMP 'Nexus Remote'
Copy-Item -Recurse $Paquete $carpeta
Add-Content "$env:SystemRoot\System32\drivers\etc\hosts" "`r`n127.0.0.1 casa.test"
"PowerShell $($PSVersionTable.PSVersion)"

Write-Host 'configurar-servidor.bat'
$respuestas = Join-Path $env:RUNNER_TEMP 'respuestas.txt'
Set-Content -Encoding ASCII $respuestas "casa.test`r`n`r`ns`r`ns`r`ns`r`n"
$salida = cmd /c "`"$carpeta\configurar-servidor.bat`" < `"$respuestas`" 2>&1" | Out-String
$salida -replace '(?<=\s)[A-Za-z0-9+/]{43}=', '(oculto)'
$testigo = [regex]::Match($salida, '(?<=\s)[A-Za-z0-9+/]{43}=').Value
Comprobar ($testigo.Length -eq 44) 'genera el testigo'
$claro = Get-ChildItem "$carpeta\datos" -File | Where-Object { (Get-Content -Raw $_.FullName).Contains($testigo) }
Comprobar (-not $claro) 'que no queda en claro en el disco'
$seguro = Get-Content "$carpeta\datos\testigo.dpapi" | ConvertTo-SecureString
Comprobar ((New-Object Net.NetworkCredential('', $seguro)).Password -eq $testigo) 'y se recupera con DPAPI'
$reglas = @(Get-NetFirewallRule -Group 'NEXUS REMOTE' -ErrorAction SilentlyContinue)
Comprobar ($reglas.Count -eq 2) "abre dos reglas en el cortafuegos ($($reglas.Count))"
foreach ($r in $reglas) {
    $puertos = $r | Get-NetFirewallPortFilter
    $programa = $r | Get-NetFirewallApplicationFilter
    Write-Host "       $($r.DisplayName): $($puertos.Protocol) $($puertos.LocalPort -join ',') $($programa.Program)"
    Comprobar (Test-Path $programa.Program) 'para un programa que existe'
}
$acceso = Join-Path ([Environment]::GetFolderPath('Startup')) 'NEXUS REMOTE servidor.lnk'
Comprobar (Test-Path $acceso) 'crea el acceso directo del inicio, a la vista'

Write-Host 'iniciar-servidor.ps1'
# Las maquinas de GitHub traen un IIS en el puerto 80, el que necesita Caddy.
Stop-Service W3SVC -Force -ErrorAction SilentlyContinue
# Un certificado propio en lugar de Let's Encrypt, que exigiria un dominio real.
$caddyfile = "$carpeta\datos\Caddyfile"
(Get-Content -Raw $caddyfile).Replace('admin off', "admin off`n`tskip_install_trust`n`tlocal_certs") | Set-Content -Encoding ASCII $caddyfile
$ventana = AbrirVentana
Comprobar (Hasta $sano) 'el servidor contesta'
Comprobar (Hasta { (curl.exe -sk https://casa.test/health) -match '"ok"' }) 'y Caddy lo sirve con TLS por su nombre'
Comprobar (Test-Path "$carpeta\datos\hosts.json") 'hay donde recordar los equipos'

$antes = (Get-Process nexus-signaling).Id
Stop-Process -Id $antes -Force
Comprobar (Hasta { (Get-Process nexus-signaling).Id -ne $antes -and (& $sano) } 40) 'si se cae, se levanta solo'

Write-Host 'comprobar-servidor.ps1'
$informe = powershell -NoProfile -ExecutionPolicy Bypass -File "$carpeta\comprobar-servidor.ps1" -IpDelRouter 100.72.3.4 | Out-String
$informe
Comprobar ($informe -match 'BIEN\s+contesta') 've el servidor'
Comprobar ($informe -match 'CGNAT') 'reconoce una IP compartida'

Write-Host 'Cerrar la ventana'
Comprobar ((CerrarVentana) -eq 1) 'hay una ventana que cerrar'
Comprobar (Hasta { $ventana.HasExited } 15) 'y se cierra'
Comprobar (Hasta $parado 15) 'no deja nada en marcha'

Write-Host 'Matar la ventana desde el Administrador de tareas'
$ventana = AbrirVentana
Comprobar (Hasta { (& $sano) -and (Get-Process caddy) }) 'vuelve a arrancar'
Stop-Process -Id $ventana.Id -Force
Comprobar (Hasta $parado 15) 'tampoco deja nada en marcha'

Get-ChildItem "$carpeta\datos\*.log" | Copy-Item -Destination $Capturas
Stop-Process -Name nexus-signaling, caddy -Force -ErrorAction SilentlyContinue
if ($script:fallos) { Write-Host "$script:fallos fallo(s)."; exit 1 }
Write-Host 'Todo correcto.'
