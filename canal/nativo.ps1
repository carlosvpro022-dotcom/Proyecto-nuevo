$ErrorActionPreference = 'Continue'
"Usuario: $(whoami)"
New-Item -ItemType Directory C:\mando | Out-Null
Set-Location canal/src-mando
cmd /c "cargo build -q --release 2>&1" | Select-String '^error' -Context 0,9
Copy-Item target\release\mando.exe C:\mando\mando.exe
icacls C:\mando /grant 'Everyone:(OI)(CI)F' | Out-Null
"--- mismo programa, sin pausa"; C:\mando\mando.exe repetir 10 0
"--- mismo programa, con pausa"; C:\mando\mando.exe repetir 5 1500
"--- programas distintos"; 1..8 | ForEach-Object { C:\mando\mando.exe repetir 1 0 }
"--- otro usuario, sin privilegios"
$clave = 'Pa1!' + [guid]::NewGuid().ToString('N').Substring(0, 9)
net user prueba $clave /add
$cred = New-Object PSCredential('prueba', (ConvertTo-SecureString $clave -AsPlainText -Force))
Set-Content C:\mando\otro.cmd "@whoami /groups | findstr Mandatory.Label > C:\mando\quien.txt`r`n@C:\mando\mando.exe repetir 4 300 > C:\mando\pobre.txt 2>&1" -Encoding Ascii
$p = Start-Process cmd.exe '/c C:\mando\otro.cmd' -Credential $cred -WorkingDirectory C:\mando -LoadUserProfile -PassThru
$p.WaitForExit(40000) | Out-Null
Get-Content C:\mando\pobre.txt; Get-Content C:\mando\quien.txt
net user prueba /delete | Out-Null
exit 0
