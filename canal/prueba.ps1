$ErrorActionPreference = 'Continue'
"Usuario: $(whoami)"
Add-Type -TypeDefinition @'
using System; using System.Runtime.InteropServices; using System.Text;
public static class V {
  [DllImport("user32.dll")] static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr w, out uint p);
  [DllImport("user32.dll", CharSet=CharSet.Unicode)] static extern int GetWindowTextW(IntPtr w, StringBuilder s, int n);
  public static string Delante() { var w = GetForegroundWindow(); uint p; GetWindowThreadProcessId(w, out p); var s = new StringBuilder(200); GetWindowTextW(w, s, 200); return p + " '" + s + "'"; }
}
'@
"delante, al empezar: $([V]::Delante())"
if ($env:CON_VENTANA -eq 'si') { Start-Process notepad; Start-Sleep 4 }
"delante, antes de probar: $([V]::Delante())"
& .\canal\verificar-servicios.ps1 -Programas .\programas
