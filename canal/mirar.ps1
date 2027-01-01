param([string]$cuando)
Add-Type -TypeDefinition @'
using System; using System.Runtime.InteropServices; using System.Text;
public static class M {
  [DllImport("user32.dll", SetLastError=true)] static extern IntPtr OpenInputDesktop(uint f, bool i, uint a);
  [DllImport("user32.dll")] static extern bool CloseDesktop(IntPtr d);
  [DllImport("user32.dll", CharSet=CharSet.Unicode)] static extern bool GetUserObjectInformationW(IntPtr h, int i, StringBuilder s, int n, out int r);
  [DllImport("user32.dll", SetLastError=true)] static extern uint SendInput(uint n, byte[] i, int s);
  [DllImport("user32.dll")] static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr w, out uint p);
  [DllImport("user32.dll", CharSet=CharSet.Unicode)] static extern int GetWindowTextW(IntPtr w, StringBuilder s, int n);
  public static string Delante() { var w = GetForegroundWindow(); uint p; GetWindowThreadProcessId(w, out p); var s = new StringBuilder(200); GetWindowTextW(w, s, 200); return p + " '" + s + "'"; }
  public static string Escritorio() { var d = OpenInputDesktop(0, false, 1); if (d == IntPtr.Zero) return "error " + Marshal.GetLastWin32Error();
    var s = new StringBuilder(256); int r; GetUserObjectInformationW(d, 2, s, 512, out r); CloseDesktop(d); return s.ToString(); }
  public static string Mover() { var i = new byte[40]; i[8] = 1; i[20] = 1; uint n = SendInput(1, i, 40); return n + " (error " + Marshal.GetLastWin32Error() + ")"; }
}
'@
"MIRAR $cuando $(Get-Date -Format HH:mm:ss): SendInput $([M]::Mover()); escritorio $([M]::Escritorio()); delante $([M]::Delante()); LogonUI $(@(Get-Process LogonUI -ErrorAction SilentlyContinue).Count)"
Get-Process | Where-Object MainWindowTitle | ForEach-Object { "MIRAR    ventana de $($_.Name): $($_.MainWindowTitle)" }
