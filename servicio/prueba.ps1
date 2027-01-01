# Solo para maquinas de GitHub de usar y tirar: cambia la contrasena del usuario y bloquea la pantalla.
$ErrorActionPreference = 'Continue'
if ($env:GITHUB_ACTIONS -ne 'true') { throw 'Esto solo se ejecuta en GitHub' }
New-Item -ItemType Directory C:\sonda, C:\sonda\privado | Out-Null
Copy-Item servicio\sonda-servicio.exe C:\sonda\
'secreto' | Set-Content C:\Users\runneradmin\secreto.txt
icacls C:\sonda /grant '*S-1-1-0:(OI)(CI)M' | Out-Null
"Usuario: $(whoami)   sesion $((Get-Process -Id $PID).SessionId)"; query session
"UAC activado: $((Get-ItemProperty HKLM:\SOFTWARE\Microsoft\Windows\CurrentVersion\Policies\System).EnableLUA)"
C:\sonda\sonda-servicio.exe; 'directo: 0x{0:X}' -f $LASTEXITCODE; Get-Item C:\sonda\sonda-servicio.exe | Select-Object Length
$p = Start-Process C:\sonda\sonda-servicio.exe -Wait -PassThru -NoNewWindow; 'con Start-Process: 0x{0:X}' -f $p.ExitCode
if ($p.ExitCode -lt 0) { Get-WinEvent -LogName Application -MaxEvents 5 | ForEach-Object Message; exit 1 }
function Wait-Parado($n) { for ($i=0; $i -lt 240; $i++) { if ((Get-Service $n).Status -eq 'Stopped') { return }; Start-Sleep -Milliseconds 500 }; "$n no termino" }
function Start-Sonda($n) { $r = sc.exe start $n; if ($LASTEXITCODE -ne 0) { "no arranca ${n}: $r"; sc.exe qc $n; Get-WinEvent -FilterHashtable @{LogName='System';ProviderName='Service Control Manager'} -MaxEvents 3 | ForEach-Object Message }; Start-Sleep 1; Wait-Parado $n; sc.exe query $n | Select-String 'EXIT_CODE' }
function New-Nucleo { sc.exe create sonda-nucleo binPath= 'C:\sonda\sonda-servicio.exe servicio nucleo' obj= 'NT SERVICE\sonda-nucleo' start= demand }
New-Nucleo
# Sin privilegios que no se le den, y carpeta solo para el.
sc.exe privs sonda-nucleo SeChangeNotifyPrivilege
sc.exe sidtype sonda-nucleo unrestricted
icacls C:\sonda\privado /inheritance:r /grant 'NT SERVICE\sonda-nucleo:(OI)(CI)M' | Out-Null
Start-Sonda sonda-nucleo
Start-Sonda sonda-nucleo
'--- se borra el servicio y se crea de nuevo, como al reinstalar'
sc.exe delete sonda-nucleo; Start-Sleep 2; New-Nucleo
Start-Sonda sonda-nucleo
'===== NUCLEO'; Get-Content C:\sonda\nucleo.txt
'--- el administrador, sin forzar permisos:'
try { Get-Content C:\sonda\privado\clave.sellada -ErrorAction Stop | Out-Null; 'pudo leer el archivo' } catch { $_.Exception.Message }
takeown /f C:\sonda\privado /r /d y | Out-Null; icacls C:\sonda\privado /grant 'Administrators:(OI)(CI)F' /t | Out-Null
C:\sonda\sonda-servicio.exe descifrar C:\sonda\privado\clave.sellada

$clave = 'Nx!' + [guid]::NewGuid().ToString('N').Substring(0,12)
net user runneradmin $clave | Out-Null
$clave | Set-Content -Encoding ascii C:\sonda\clave-de-prueba
# Un Windows de escritorio no pide Ctrl+Alt+Supr; el de servidor, si.
Set-ItemProperty HKLM:\SOFTWARE\Microsoft\Windows\CurrentVersion\Policies\System DisableCAD 1 -Type DWord
sc.exe create sonda-supervisor binPath= 'C:\sonda\sonda-servicio.exe servicio supervisor' start= demand
Start-Sonda sonda-supervisor
foreach ($f in Get-ChildItem C:\sonda\*.txt | Where-Object Name -ne 'nucleo.txt' | Sort-Object Name) { "===== $($f.Name)"; Get-Content $f.FullName }
Add-Type -AssemblyName System.Drawing
foreach ($f in Get-ChildItem C:\sonda\*.bmp) {
  $b = [Drawing.Image]::FromFile($f.FullName); $m = New-Object IO.MemoryStream; $b.Save($m, [Drawing.Imaging.ImageFormat]::Jpeg)
  "IMAGEN $($f.BaseName) $([Convert]::ToBase64String($m.ToArray()))"
}
exit 0
