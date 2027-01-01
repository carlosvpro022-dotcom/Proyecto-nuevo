$ErrorActionPreference = 'Continue'
"Usuario: $(whoami)"
New-Item -ItemType Directory C:\mando | Out-Null
Set-Location canal/src-mando
cmd /c "cargo build -q --release 2>&1" | Select-String '^error' -Context 0,9
Copy-Item target\release\mando.exe C:\mando\mando.exe
icacls C:\mando /grant 'Everyone:(OI)(CI)F' | Out-Null
Invoke-WebRequest -UseBasicParsing 'https://github.com/nefarius/ViGEmBus/releases/download/v1.22.0/ViGEmBus_1.22.0_x64_x86_arm64.exe' -OutFile vigem.exe
$i = Start-Process .\vigem.exe '/exenoui /qn /norestart' -PassThru; $i.WaitForExit(120000) | Out-Null; "--- instalado, codigo $($i.ExitCode)"
"--- mismo programa, sin pausa"; C:\mando\mando.exe bus 15 0
"--- mismo programa, con pausa"; C:\mando\mando.exe bus 5 1500
"--- programas distintos"; 1..8 | ForEach-Object { C:\mando\mando.exe bus 1 0 }
"--- otro usuario, sin privilegios"
$clave = 'Pa1!' + [guid]::NewGuid().ToString('N').Substring(0, 9)
net user prueba $clave /add
$cred = New-Object PSCredential('prueba', (ConvertTo-SecureString $clave -AsPlainText -Force))
Set-Content C:\mando\otro.cmd "@whoami /groups | findstr Mandatory.Label > C:\mando\quien.txt`r`n@C:\mando\mando.exe bus 4 300 > C:\mando\pobre.txt 2>&1" -Encoding Ascii
$p = Start-Process cmd.exe '/c C:\mando\otro.cmd' -Credential $cred -WorkingDirectory C:\mando -LoadUserProfile -PassThru
$p.WaitForExit(40000) | Out-Null
Get-Content C:\mando\pobre.txt; Get-Content C:\mando\quien.txt
net user prueba /delete | Out-Null
exit 0
