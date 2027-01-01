$ErrorActionPreference = 'Continue'
"Usuario: $(whoami)"
(Get-CimInstance Win32_OperatingSystem).Caption
function Probar([string]$como) {
  "--- $como"
  $l = Start-Process .\canal\mando.exe leer -PassThru -NoNewWindow -RedirectStandardOutput "lee-$como.txt"
  Start-Sleep 1
  & .\canal\mando.exe $como; "salida del que pone: $LASTEXITCODE"
  $l.WaitForExit(20000) | Out-Null
  "salida del que lee: $($l.ExitCode)"; Get-Content "lee-$como.txt"
}
Probar windows
Probar vigem
"--- instalar ViGEmBus"
Invoke-WebRequest -UseBasicParsing 'https://github.com/nefarius/ViGEmBus/releases/download/v1.22.0/ViGEmBus_1.22.0_x64_x86_arm64.exe' -OutFile vigem.exe
Get-AuthenticodeSignature vigem.exe | Format-List Status, @{n='Quien';e={$_.SignerCertificate.Subject}}
"sha256 $((Get-FileHash vigem.exe).Hash)  tamano $((Get-Item vigem.exe).Length)"
$p = Start-Process .\vigem.exe '/exenoui /qn /norestart' -PassThru; $p.WaitForExit(120000) | Out-Null
"codigo $($p.ExitCode)"
Get-PnpDevice -ErrorAction SilentlyContinue | Where-Object FriendlyName -match 'Virtual Gamepad|ViGEm' | Format-Table -Auto Status, FriendlyName, InstanceId | Out-String
Probar vigem
Get-PnpDevice -ErrorAction SilentlyContinue | Where-Object InstanceId -match 'VID_045E' | Format-Table -Auto Status, Problem, FriendlyName, InstanceId | Out-String
exit 0
