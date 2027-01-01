$ErrorActionPreference = 'Continue'
"Usuario: $(whoami)"
(Get-ItemProperty HKLM:\SOFTWARE\Microsoft\Windows\CurrentVersion\Policies\System).EnableLUA
New-Item -ItemType Directory C:\mando | Out-Null
Set-Location canal/src-mando
cmd /c "cargo build -q --release 2>&1" | Select-Object -Last 5
Copy-Item target\release\mando.exe C:\mando\mando.exe
icacls C:\mando /grant 'Everyone:(OI)(CI)F' | Out-Null
$clave = 'P' + [guid]::NewGuid().ToString('N') + 'a1!'
net user prueba $clave /add | Out-Null
$cred = New-Object PSCredential('prueba', (ConvertTo-SecureString $clave -AsPlainText -Force))
function Ver([string]$titulo, [scriptblock]$poner) {
  "--- $titulo"
  $l = Start-Process C:\mando\mando.exe leer -PassThru -NoNewWindow -RedirectStandardOutput lee.txt; Start-Sleep 1
  & $poner
  $l.WaitForExit(20000) | Out-Null; Get-Content lee.txt
}
Set-Content C:\mando\otro.cmd "@whoami /groups | findstr Mandatory.Label > C:\mando\quien.txt`r`n@C:\mando\mando.exe windows > C:\mando\pobre.txt 2>&1" -Encoding Ascii
Ver 'otro usuario, sin privilegios' { Start-Process cmd.exe '/c C:\mando\otro.cmd' -Credential $cred -WorkingDirectory C:\mando -LoadUserProfile }
Get-Content C:\mando\pobre.txt; Get-Content C:\mando\quien.txt
Remove-Item C:\mando\pobre.txt
# El mismo usuario, con integridad media.
Copy-Item C:\mando\mando.exe C:\mando\medio.exe
icacls C:\mando\medio.exe /setintegritylevel M
Set-Content C:\mando\medio.cmd "@whoami /groups | findstr Mandatory.Label > C:\mando\quien.txt`r`n@C:\mando\medio.exe windows > C:\mando\pobre.txt 2>&1" -Encoding Ascii
Ver 'tarea limitada' {
  schtasks /create /f /tn medio /tr C:\mando\medio.cmd /sc once /st 23:59 /rl LIMITED /it | Out-Null
  schtasks /run /tn medio
}
Get-Content C:\mando\pobre.txt; Get-Content C:\mando\quien.txt
Ver 'administrador' { & C:\mando\mando.exe windows }
net user prueba /delete | Out-Null
exit 0
