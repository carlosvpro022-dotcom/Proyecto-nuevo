$ErrorActionPreference = 'Continue'
"Usuario: $(whoami)"
Invoke-WebRequest -UseBasicParsing 'https://github.com/nefarius/ViGEmBus/releases/download/v1.22.0/ViGEmBus_1.22.0_x64_x86_arm64.exe' -OutFile vigem.exe
$p = Start-Process .\vigem.exe '/exenoui /qn /norestart' -PassThru -Wait; "--- instalado $($p.ExitCode)"
Push-Location canal\src-mando; cmd /c "cargo build -q --release 2>&1" | Select-String '^error' -Context 0,9; Pop-Location
"--- nativo"; .\canal\src-mando\target\release\mando.exe; "salida $LASTEXITCODE"
"--- emulado"; .\canal\mando.exe; "salida $LASTEXITCODE"
exit 0
