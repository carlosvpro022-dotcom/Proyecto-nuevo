$ErrorActionPreference = 'Continue'
"Usuario: $(whoami)"
Invoke-WebRequest -UseBasicParsing 'https://github.com/nefarius/ViGEmBus/releases/download/v1.22.0/ViGEmBus_1.22.0_x64_x86_arm64.exe' -OutFile vigem.exe
$p = Start-Process .\vigem.exe '/exenoui /qn /norestart' -PassThru -Wait; "--- instalado $($p.ExitCode)"
.\canal\mando.exe
"--- otra vez"; .\canal\mando.exe
Get-Process | Sort-Object CPU -Descending | Select-Object -First 8 | ForEach-Object { "PROC $($_.Name) $([int]$_.CPU)" }
exit 0
