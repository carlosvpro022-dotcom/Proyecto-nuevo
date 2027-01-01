$ErrorActionPreference = 'Continue'
"Usuario: $(whoami)"
$env:PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD = "1"
npm install --no-save --no-package-lock playwright | Out-Null
$directiva = "HKLM:\Software\Policies\Microsoft\Edge\WebView2\AdditionalBrowserArguments"
New-Item -Force $directiva | Out-Null
New-ItemProperty -Force $directiva -Name nexus-host.exe -Value "--remote-debugging-port=9222" | Out-Null
node canal/verificar-en-windows.mjs paquete capturas
$salida = $LASTEXITCODE
Add-Type -AssemblyName System.Drawing
Get-ChildItem capturas\*.png | ForEach-Object { $i = [Drawing.Image]::FromFile($_.FullName); $m = New-Object IO.MemoryStream; $i.Save($m, [Drawing.Imaging.ImageFormat]::Jpeg); "IMAGEN $($_.BaseName) $([Convert]::ToBase64String($m.ToArray()))" }
exit $salida
