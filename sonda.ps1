Add-Type -Name W -Namespace S -MemberDefinition @'
public delegate bool F(IntPtr h, IntPtr l);
[DllImport("user32.dll")] public static extern bool EnumWindows(F f, IntPtr l);
[DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr h);
[DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr h, out uint p);
[DllImport("user32.dll", CharSet=CharSet.Unicode)] public static extern int GetClassName(IntPtr h, System.Text.StringBuilder s, int n);
[DllImport("user32.dll")] public static extern bool PostMessage(IntPtr h, uint m, IntPtr w, IntPtr l);
public static string Clase(IntPtr h) { var s = new System.Text.StringBuilder(200); GetClassName(h, s, 200); return s.ToString(); }
public static System.Collections.Generic.List<IntPtr> Todas() { var r = new System.Collections.Generic.List<IntPtr>(); EnumWindows((h,l)=>{ r.Add(h); return true; }, IntPtr.Zero); return r; }
'@
function Consolas { [S.W]::Todas() | Where-Object { [S.W]::Clase($_) -match 'Console|CASCADIA|Pseudo' } | ForEach-Object { $x=[uint32]0; $null=[S.W]::GetWindowThreadProcessId($_, [ref]$x); [pscustomobject]@{h=$_; clase=[S.W]::Clase($_); visible=[S.W]::IsWindowVisible($_); dueno=(Get-Process -Id $x -EA 0).Name; id=$x} } }
function Hijos { @(Get-Process ping,caddy -EA 0 | ForEach-Object Name) -join ',' }
[Environment]::OSVersion.VersionString
Get-ItemProperty 'HKCU:\Console\%%Startup' -EA 0 | Format-List Delegation*
"WT: $((Get-AppxPackage *WindowsTerminal* -EA 0).Version)"
foreach ($modo in 'cerrar-visible','matar') { foreach ($trabajo in $false,$true) {
  $marca = "m$(Get-Random)"
  "=== $modo trabajo=$trabajo"
  $a = '-NoProfile','-ExecutionPolicy','Bypass','-File',"$PSScriptRoot\ventana.ps1",'-Marca',$marca
  if ($trabajo) { $a += '-Atarlos' }
  $previas = @(Consolas | ForEach-Object { $_.h })
  $v = Start-Process powershell -PassThru -ArgumentList $a
  $n=0; while (-not (Test-Path "$env:TEMP\$marca.ok") -and $n++ -lt 60) { Start-Sleep -Milliseconds 500 }
  Start-Sleep 1
  $v.Refresh()
  "hijos antes: $(Hijos)  handle principal: $($v.MainWindowHandle)"
  Get-Content "$env:TEMP\$marca.txt"
  if ($modo -eq 'cerrar') { "CloseMainWindow: $($v.CloseMainWindow())" }
  elseif ($modo -eq 'cerrar-visible') { Consolas | Where-Object { $_.visible -and $previas -notcontains $_.h -and $_.clase -ne 'PseudoConsoleWindow' } | ForEach-Object { "WM_CLOSE $($_.clase): $([S.W]::PostMessage($_.h, 0x10, 0, 0))" } }
  else { Stop-Process -Id $v.Id -Force }
  foreach ($s in 1,3) { Start-Sleep $(if($s -eq 1){1}elseif($s -eq 3){2}else{5}); "a los ${s}s: ventana=$([bool](Get-Process -Id $v.Id -EA 0)) hijos=$(Hijos)" }
  Stop-Process -Id $v.Id -Force -EA 0; Stop-Process -Name ping,caddy -Force -EA 0; Start-Sleep 1
} }
