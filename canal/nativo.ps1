$ErrorActionPreference = 'Continue'
Set-Location canal/src-mando
cmd /c "cargo build -q --release 2>&1" | Select-Object -Last 15
$exe = Resolve-Path target\release\mando.exe
$l = Start-Process $exe leer -PassThru -NoNewWindow -RedirectStandardOutput lee.txt
Start-Sleep 1
"--- lo de Windows"
& $exe windows; "salida $LASTEXITCODE"
$l.WaitForExit(20000) | Out-Null
Get-Content lee.txt
exit 0
