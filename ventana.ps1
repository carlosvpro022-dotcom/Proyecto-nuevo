param([switch]$Trabajo, [string]$Marca)
function Atar($p) {
    if (-not $script:trabajo) {
        Add-Type -Namespace Nexus -Name Trabajo -MemberDefinition @'
[DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
public static extern IntPtr CreateJobObject(IntPtr seguridad, string nombre);
[DllImport("kernel32.dll", SetLastError = true)]
public static extern bool SetInformationJobObject(IntPtr trabajo, int clase, byte[] datos, uint largo);
[DllImport("kernel32.dll", SetLastError = true)]
public static extern bool AssignProcessToJobObject(IntPtr trabajo, IntPtr proceso);
'@
        $script:trabajo = [Nexus.Trabajo]::CreateJobObject([IntPtr]::Zero, $null)
        $largo = if ([IntPtr]::Size -eq 8) { 144 } else { 112 }
        $limites = New-Object byte[] $largo
        [BitConverter]::GetBytes([uint32]0x2000).CopyTo($limites, 16)
        "limites $([Nexus.Trabajo]::SetInformationJobObject($script:trabajo, 9, $limites, $largo))"
    }
    "atado $([Nexus.Trabajo]::AssignProcessToJobObject($script:trabajo, $p.Handle))"
}
$t = Get-Date
try {
  foreach ($c in @(@('ping.exe','-t 127.0.0.1'), @("$PSScriptRoot\NexusRemote-prueba\caddy.exe",'run'))) {
    $p = Start-Process $c[0] $c[1] -NoNewWindow -PassThru -RedirectStandardOutput "$env:TEMP\$Marca-$($p.Id).o" -RedirectStandardError "$env:TEMP\$Marca-$($p.Id).e"
    $null = $p.Handle
    if ($Trabajo) { Atar $p }
  }
  "listo en $(((Get-Date)-$t).TotalSeconds)"
} catch { "$_" } finally { }
Set-Content "$env:TEMP\$Marca.ok" ok
while ($true) { Start-Sleep 1 }
