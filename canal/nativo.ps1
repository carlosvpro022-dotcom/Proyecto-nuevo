param([int]$n)
$ErrorActionPreference = 'Continue'
"Usuario: $(whoami)"
Invoke-WebRequest -UseBasicParsing 'https://github.com/nefarius/ViGEmBus/releases/download/v1.22.0/ViGEmBus_1.22.0_x64_x86_arm64.exe' -OutFile vigem.exe
$p = Start-Process .\vigem.exe '/exenoui /qn /norestart' -PassThru -Wait
if ($n % 2) { "--- como un juego"; .\canal\mando.exe juego } else { "--- sin ventana"; .\canal\mando.exe }
exit 0
