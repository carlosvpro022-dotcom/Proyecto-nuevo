"WebView2: " + (Get-ItemProperty 'HKLM:\SOFTWARE\WOW6432Node\Microsoft\EdgeUpdate\Clients\{F3017226-FE2A-4295-8BDF-00C3A9A7E4C5}' -EA 0).pv
Get-ItemProperty 'HKLM:\Software\Policies\Microsoft\Edge\WebView2*' -EA 0 | Out-String
"elevado: " + ([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole('Administrators')
function Ver($t) {
  "--- $t"
  Get-Process nexus-host -EA 0 | Format-List Id,MainWindowTitle,MainWindowHandle,Responding | Out-String
  Get-CimInstance Win32_Process -Filter "name='msedgewebview2.exe'" | ForEach-Object { $c=$_.CommandLine; "$($_.ProcessId) padre=$($_.ParentProcessId) " + ($c -replace '(?s)^.*?msedgewebview2.exe"?','').Substring(0,[Math]::Min(900,($c -replace '(?s)^.*?msedgewebview2.exe"?','').Length)) } | Select-Object -First 3
  try { (Invoke-WebRequest -UseBasicParsing -TimeoutSec 3 http://127.0.0.1:9222/json/version).Content } catch { "9222: $_" }
  Get-NetTCPConnection -State Listen -EA 0 | Where-Object LocalPort -in 9222,8443 | Format-Table LocalAddress,LocalPort,OwningProcess | Out-String
}
$env:WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS='--remote-debugging-port=9222'
$exe = Resolve-Path NexusRemote-prueba\nexus-host.exe
$p = Start-Process $exe -PassThru; Start-Sleep 12; Ver 'variable de entorno'
Add-Type -AssemblyName System.Windows.Forms,System.Drawing
$b=[Windows.Forms.Screen]::PrimaryScreen.Bounds; $i=New-Object Drawing.Bitmap $b.Width,$b.Height
[Drawing.Graphics]::FromImage($i).CopyFromScreen(0,0,0,0,$i.Size); $m=New-Object IO.MemoryStream; $i.Save($m,[Drawing.Imaging.ImageFormat]::Jpeg); "FOTO $([Convert]::ToBase64String($m.ToArray()))"
Stop-Process -Id $p.Id -Force; Start-Sleep 3
Remove-Item env:WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS
foreach ($h in 'HKCU','HKLM') {
  $k="${h}:\Software\Policies\Microsoft\Edge\WebView2\AdditionalBrowserArguments"
  New-Item -Force $k | Out-Null; New-ItemProperty -Force $k -Name 'nexus-host.exe' -Value '--remote-debugging-port=9222' | Out-Null
  $p = Start-Process $exe -PassThru; Start-Sleep 10; Ver "registro $h"; Stop-Process -Id $p.Id -Force; Start-Sleep 3; Remove-Item -Recurse $k
}
