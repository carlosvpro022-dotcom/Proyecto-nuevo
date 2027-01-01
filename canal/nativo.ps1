$ErrorActionPreference = 'Continue'
"Usuario: $(whoami)"
Push-Location canal/ws
cmd /c "cargo test -p nexus-input -- --ignored --nocapture 2>&1" | Select-Object -Last 25
Pop-Location
Set-Location canal/src-mando
cmd /c "cargo build -q --release 2>&1" | Select-Object -Last 5
$exe = (Resolve-Path target\release\mando.exe).Path
function Leer { $script:l = Start-Process $exe leer -PassThru -NoNewWindow -RedirectStandardOutput lee.txt; Start-Sleep 1 }
"--- lo matan con el boton pulsado"
Leer
$p = Start-Process $exe windows -PassThru -NoNewWindow
Start-Sleep -Milliseconds 2500; Stop-Process -Id $p.Id -Force; "muerto"
$l.WaitForExit(20000) | Out-Null; Get-Content lee.txt
"--- sin privilegios"
Leer
Set-Content pobre.cmd "@whoami /groups > quien.txt`r`n@`"$exe`" windows > pobre.txt 2>&1" -Encoding Ascii
runas /trustlevel:0x20000 "cmd /c `"$((Resolve-Path pobre.cmd).Path)`""
$l.WaitForExit(20000) | Out-Null; Get-Content lee.txt; Get-Content pobre.txt; Get-Content quien.txt | Select-String 'Mandatory|Administrators'
exit 0
