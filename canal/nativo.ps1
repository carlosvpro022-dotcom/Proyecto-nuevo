$ErrorActionPreference = 'Continue'
"Usuario: $(whoami)"
Push-Location canal/ws
"--- sin instalar"
cmd /c "cargo test -p nexus-input -- --ignored --nocapture mando 2>&1" | Select-Object -Last 14
Invoke-WebRequest -UseBasicParsing 'https://github.com/nefarius/ViGEmBus/releases/download/v1.22.0/ViGEmBus_1.22.0_x64_x86_arm64.exe' -OutFile vigem.exe
$p = Start-Process .\vigem.exe '/exenoui /qn /norestart' -PassThru -Wait; "--- instalado $($p.ExitCode)"
cmd /c "cargo test -p nexus-input -- --ignored --nocapture mando 2>&1" | Select-Object -Last 60
exit 0
