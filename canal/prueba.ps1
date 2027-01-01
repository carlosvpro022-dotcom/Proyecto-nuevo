# Solo para maquinas de GitHub de usar y tirar.
$ErrorActionPreference = 'Continue'
if ($env:GITHUB_ACTIONS -ne 'true') { throw 'Esto solo se ejecuta en GitHub' }
New-Item -ItemType Directory C:\sonda | Out-Null
Copy-Item canal\sonda-canal.exe C:\sonda\
icacls C:\sonda /grant '*S-1-1-0:(OI)(CI)M' | Out-Null
"Usuario: $(whoami)"
C:\sonda\sonda-canal.exe; 'directo: 0x{0:X}' -f $LASTEXITCODE
$yo = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value
sc.exe create sonda-nucleo binPath= 'C:\sonda\sonda-canal.exe servicio nucleo' obj= 'NT SERVICE\sonda-nucleo' start= demand
sc.exe privs sonda-nucleo SeChangeNotifyPrivilege
sc.exe create sonda-super binPath= "C:\sonda\sonda-canal.exe servicio supervisor $yo" start= demand
sc.exe start sonda-nucleo | Select-String STATE; Start-Sleep 2; sc.exe start sonda-super | Select-String STATE
for ($i=0; $i -lt 140; $i++) { if (-not (Get-Service sonda-* | Where-Object Status -ne 'Stopped')) { break }; Start-Sleep -Milliseconds 500 }
foreach ($f in Get-ChildItem C:\sonda\*.txt | Sort-Object Name) { "===== $($f.Name)"; Get-Content $f.FullName }
exit 0
