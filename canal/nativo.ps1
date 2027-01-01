$ErrorActionPreference = 'Continue'
"Usuario: $(whoami)"
Invoke-WebRequest -UseBasicParsing 'https://github.com/nefarius/ViGEmBus/releases/download/v1.22.0/ViGEmBus_1.22.0_x64_x86_arm64.exe' -OutFile vigem.exe
$p = Start-Process .\vigem.exe '/exenoui /qn /norestart' -PassThru -Wait; "--- instalado $($p.ExitCode)"
.\canal\entrada.exe --ignored --nocapture mando
"salida $LASTEXITCODE"
exit 0
