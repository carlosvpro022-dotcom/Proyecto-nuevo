param([switch]$Atarlos, [string]$Marca)
function Atar($p) {
    if (-not $script:asidero) {
        Add-Type -Namespace Nexus -Name Trabajo -MemberDefinition @'
[DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
public static extern IntPtr CreateJobObject(IntPtr seguridad, string nombre);
[DllImport("kernel32.dll", SetLastError = true)]
public static extern bool SetInformationJobObject(IntPtr trabajo, int clase, byte[] datos, uint largo);
[DllImport("kernel32.dll", SetLastError = true)]
public static extern bool AssignProcessToJobObject(IntPtr trabajo, IntPtr proceso);
'@
        $script:asidero = [Nexus.Trabajo]::CreateJobObject([IntPtr]::Zero, $null)
        $largo = if ([IntPtr]::Size -eq 8) { 144 } else { 112 }
        $limites = New-Object byte[] $largo
        [BitConverter]::GetBytes([uint32]0x2000).CopyTo($limites, 16)
        "limites $([Nexus.Trabajo]::SetInformationJobObject($script:asidero, 9, $limites, $largo))"
    }
    "atado $([Nexus.Trabajo]::AssignProcessToJobObject($script:asidero, $p.Handle))"
}
$t = Get-Date
try {
  foreach ($c in @(@('ping.exe','-t 127.0.0.1'), @("$PSScriptRoot\NexusRemote-prueba\caddy.exe",'run'))) {
    $p = Start-Process $c[0] $c[1] -NoNewWindow -PassThru -RedirectStandardOutput "$env:TEMP\$Marca-$($p.Id).o" -RedirectStandardError "$env:TEMP\$Marca-$($p.Id).e"
    $null = $p.Handle
    if ($Atarlos) { Atar $p }
  }
  Set-Content "$env:TEMP\$Marca.txt" "listo en $(((Get-Date)-$t).TotalSeconds)"
} catch { Set-Content "$env:TEMP\$Marca.txt" "FALLO $_" } finally { }
Set-Content "$env:TEMP\$Marca.ok" ok
while ($true) { Start-Sleep 1 }
