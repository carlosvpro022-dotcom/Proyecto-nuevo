param($carpeta)
$ErrorActionPreference = 'Continue'
Get-ChildItem $carpeta | Format-Table Name, Length | Out-String
Get-FileHash "$carpeta\*.exe" | ForEach-Object { "$($_.Hash.Substring(0,12)) $(Split-Path -Leaf $_.Path)" }
Get-MpComputerStatus -ErrorAction SilentlyContinue | Select-Object RealTimeProtectionEnabled, AntivirusEnabled | Out-String
Add-Type 'using System;using System.Runtime.InteropServices;public static class K{[DllImport("kernel32",SetLastError=true,CharSet=CharSet.Unicode)]public static extern IntPtr LoadLibraryW(string n);[DllImport("kernel32",CharSet=CharSet.Ansi)]public static extern IntPtr GetProcAddress(IntPtr m,string n);}'
Write-Host '== funciones que faltan'
foreach ($l in Get-Content importes.txt) {
  $e, $d, $f = $l -split ' '
  $m = [K]::LoadLibraryW($d)
  if ($m -eq 0) { $m = [K]::LoadLibraryW((Join-Path (Resolve-Path $carpeta) $d)) }
  if ($m -eq 0) { "SIN DLL $l" } elseif ([K]::GetProcAddress($m, $f) -eq 0) { "FALTA $l" }
}
Write-Host '== ejecuciones'
$env:NEXUS_BIND_ADDRESS='127.0.0.1:8443'; $env:NEXUS_PUBLIC_URL='ws://127.0.0.1:8443/v1/signaling'; $env:NEXUS_ALLOW_NO_RELAY='true'
$env:NEXUS_HOST_ENROLLMENT_TOKEN = [guid]::NewGuid().Guid + [guid]::NewGuid().Guid; $env:NEXUS_WEB_ROOT = "$carpeta\web"; $env:RUST_BACKTRACE='1'
foreach ($e in 'nexus-diagnostico','nexus-signaling','nexus-host','caddy') {
  $i = New-Object Diagnostics.ProcessStartInfo (Resolve-Path "$carpeta\$e.exe").Path
  if ($e -eq 'caddy') { $i.Arguments = 'version' }
  $i.WorkingDirectory = (Resolve-Path $carpeta).Path
  $i.UseShellExecute=$false; $i.RedirectStandardOutput=$true; $i.RedirectStandardError=$true; $i.RedirectStandardInput=$true
  try { $p = [Diagnostics.Process]::Start($i) } catch { "$e NO ARRANCA: $_"; continue }
  $o = $p.StandardOutput.ReadToEndAsync(); $r = $p.StandardError.ReadToEndAsync(); $p.StandardInput.Close()
  if ($p.WaitForExit(15000)) { "--- $e termino con 0x{0:X8}" -f $p.ExitCode } else { "--- $e SIGUE VIVO a los 15 s"; $p.Kill() }
  $o.Result; $r.Result
}
Write-Host '== registro de Windows'
Get-WinEvent -FilterHashtable @{LogName='Application'; StartTime=(Get-Date).AddMinutes(-5)} -MaxEvents 15 -ErrorAction SilentlyContinue | ForEach-Object { "$($_.ProviderName) $($_.Id): $($_.Message)" }
Get-WinEvent -FilterHashtable @{LogName='Microsoft-Windows-CodeIntegrity/Operational'; StartTime=(Get-Date).AddMinutes(-5)} -MaxEvents 8 -ErrorAction SilentlyContinue | ForEach-Object { "CodeIntegrity $($_.Id): $($_.Message)" }
exit 0
