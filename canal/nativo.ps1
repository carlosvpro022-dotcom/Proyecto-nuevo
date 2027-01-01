param([int]$n)
$ErrorActionPreference = 'Continue'
"Usuario: $(whoami)"
Invoke-WebRequest -UseBasicParsing 'https://github.com/nefarius/ViGEmBus/releases/download/v1.22.0/ViGEmBus_1.22.0_x64_x86_arm64.exe' -OutFile vigem.exe
$p = Start-Process .\vigem.exe '/exenoui /qn /norestart' -PassThru -Wait; "--- instalado $($p.ExitCode)"
if ($n % 2) { "--- sin bienvenida"; Get-Process WWAHost, SearchHost -ErrorAction SilentlyContinue | Stop-Process -Force } else { "--- con bienvenida" }
foreach ($v in 1..4) { .\canal\entrada.exe --ignored --nocapture mando 2>&1 | Out-String -Stream | Select-String 'result|boton|panicked|delante|aparece|gatillos|suelta solo$' }
exit 0
