//! Sonda de la fase 2. Solo para una maquina de usar y tirar: NO es parte del producto.
//!
//! Averigua que deja hacer Windows a un servicio sin privilegios y a otro del sistema.
use std::ffi::c_void;
use std::io::Write;
use std::time::Duration;
use windows::Win32::Foundation::*;
use windows::Win32::Graphics::Direct3D::*;
use windows::Win32::Graphics::Direct3D11::*;
use windows::Win32::Graphics::Dxgi::*;
use windows::Win32::Graphics::Gdi::*;
use windows::Win32::Security::Cryptography::*;
use windows::Win32::Security::*;
use windows::Win32::System::Environment::*;
use windows::Win32::System::RemoteDesktop::*;
use windows::Win32::System::Services::*;
use windows::Win32::System::StationsAndDesktops::*;
use windows::Win32::System::Threading::*;
use windows::Win32::UI::Input::KeyboardAndMouse::*;
use windows::Win32::UI::WindowsAndMessaging::*;
use windows::core::{Interface, PCWSTR, PWSTR};

const DIR: &str = r"C:\sonda";
type R<T> = Result<T, String>;

fn e<T: std::fmt::Display>(donde: &str) -> impl FnOnce(T) -> String + '_ {
    move |x| format!("{donde}: {x}")
}
fn ancho(s: &str) -> Vec<u16> {
    s.encode_utf16().chain(Some(0)).collect()
}
fn anota(archivo: &str, linea: &str) {
    if let Ok(mut f) = std::fs::OpenOptions::new().create(true).append(true).open(format!("{DIR}\\{archivo}.txt")) {
        let _ = writeln!(f, "{linea}");
    }
}
fn orden(programa: &str, args: &[&str]) -> String {
    match std::process::Command::new(programa).args(args).output() {
        Ok(o) => String::from_utf8_lossy(&o.stdout).trim().to_owned(),
        Err(x) => format!("no se pudo: {x}"),
    }
}

// ---------- cifrado atado a la cuenta
fn dpapi(datos: &[u8], cifrar: bool) -> R<Vec<u8>> {
    let entra = CRYPT_INTEGER_BLOB { cbData: datos.len() as u32, pbData: datos.as_ptr().cast_mut() };
    let mut sale = CRYPT_INTEGER_BLOB::default();
    unsafe {
        if cifrar {
            CryptProtectData(&entra, None, None, None, None, CRYPTPROTECT_UI_FORBIDDEN, &mut sale)
        } else {
            CryptUnprotectData(&entra, None, None, None, None, CRYPTPROTECT_UI_FORBIDDEN, &mut sale)
        }
        .map_err(e(if cifrar { "cifrar" } else { "descifrar" }))?;
        Ok(std::slice::from_raw_parts(sale.pbData, sale.cbData as usize).to_vec())
    }
}

fn nucleo() {
    let n = "nucleo";
    anota(n, &format!("== arranca como {}", orden("whoami", &[])));
    anota(n, &format!("perfil {:?}", std::env::var("USERPROFILE")));
    for l in orden("whoami", &["/priv"]).lines().filter(|l| l.starts_with("Se")) {
        anota(n, &format!("privilegio {l}"));
    }
    for l in orden("whoami", &["/groups"]).lines().filter(|l| l.contains("Admin") || l.contains("Mandatory")) {
        anota(n, &format!("grupo {l}"));
    }
    let sellado = format!("{DIR}\\privado\\clave.sellada");
    const CLARO: &[u8] = b"clave de mentira de la sonda";
    match std::fs::read(&sellado) {
        Ok(b) => anota(n, &format!("descifrar lo de otro arranque: {:?}", dpapi(&b, false).map(|d| d == CLARO))),
        Err(x) => {
            anota(n, &format!("no habia nada ({x}); sellar"));
            let r = dpapi(CLARO, true).and_then(|b| std::fs::write(&sellado, b).map_err(e("escribir")));
            anota(n, &format!("sellar: {r:?}"));
        }
    }
    for p in [r"C:\Users\runneradmin\secreto.txt", r"C:\Windows\sonda.txt", r"C:\Program Files\sonda.txt"] {
        anota(n, &format!("leer {p}: {:?}", std::fs::read(p).map(|b| b.len()).map_err(|x| x.to_string())));
        anota(n, &format!("escribir {p}: {:?}", std::fs::write(p, "x").map_err(|x| x.to_string())));
    }
    let red = std::net::UdpSocket::bind("0.0.0.0:0").map_err(|x| x.to_string())
        .and_then(|s| s.send_to(b"x", "1.1.1.1:9").map_err(|x| x.to_string()));
    anota(n, &format!("red UDP: {red:?}"));
    anota(n, &format!("red TCP: {:?}", std::net::TcpListener::bind("127.0.0.1:0").map(|_| "escucha").map_err(|x| x.to_string())));
    anota(n, "fin");
}

// ---------- el que tiene privilegios y lanza agentes
fn testigo_sistema(sesion: u32) -> R<HANDLE> {
    unsafe {
        let mut mio = HANDLE::default();
        OpenProcessToken(GetCurrentProcess(), TOKEN_ALL_ACCESS, &mut mio).map_err(e("OpenProcessToken"))?;
        let mut otro = HANDLE::default();
        DuplicateTokenEx(mio, TOKEN_ALL_ACCESS, None, SecurityImpersonation, TokenPrimary, &mut otro).map_err(e("DuplicateTokenEx"))?;
        SetTokenInformation(otro, TokenSessionId, (&raw const sesion).cast(), 4).map_err(e("SetTokenInformation"))?;
        Ok(otro)
    }
}
fn testigo_usuario(sesion: u32) -> R<HANDLE> {
    let mut t = HANDLE::default();
    unsafe { WTSQueryUserToken(sesion, &mut t) }.map_err(e("WTSQueryUserToken"))?;
    Ok(t)
}
fn lanzar(testigo: HANDLE, escritorio: &str, args: &str) -> R<u32> {
    let exe = std::env::current_exe().map_err(e("exe"))?;
    let mut linea = ancho(&format!("\"{}\" {args}", exe.display()));
    let mut esc = ancho(escritorio);
    let si = STARTUPINFOW { cb: size_of::<STARTUPINFOW>() as u32, lpDesktop: PWSTR(esc.as_mut_ptr()), ..Default::default() };
    let mut pi = PROCESS_INFORMATION::default();
    unsafe {
        let mut entorno: *mut c_void = std::ptr::null_mut();
        let _ = CreateEnvironmentBlock(&mut entorno, Some(testigo), false);
        CreateProcessAsUserW(Some(testigo), PCWSTR::null(), Some(PWSTR(linea.as_mut_ptr())), None, None, false,
            CREATE_UNICODE_ENVIRONMENT | CREATE_NO_WINDOW, Some(entorno.cast_const()), PCWSTR::null(), &si, &mut pi)
            .map_err(e("CreateProcessAsUser"))?;
        let espera = WaitForSingleObject(pi.hProcess, 40_000);
        let mut codigo = 0;
        let _ = GetExitCodeProcess(pi.hProcess, &mut codigo);
        if espera != WAIT_OBJECT_0 { let _ = TerminateProcess(pi.hProcess, 99); return Err("no termino en 40 s".into()); }
        Ok(codigo)
    }
}
fn sesiones() -> Vec<String> {
    unsafe {
        let (mut p, mut n) = (std::ptr::null_mut(), 0);
        if WTSEnumerateSessionsW(None, 0, 1, &mut p, &mut n).is_err() { return vec![]; }
        std::slice::from_raw_parts(p, n as usize).iter()
            .map(|s| format!("{}={}/{:?}", s.SessionId, s.pWinStationName.to_string().unwrap_or_default(), s.State)).collect()
    }
}
fn supervisor() {
    let n = "supervisor";
    anota(n, &format!("== arranca como {}", orden("whoami", &[])));
    let sesion = unsafe { WTSGetActiveConsoleSessionId() };
    anota(n, &format!("sesiones {:?}; la de la pantalla es {sesion}", sesiones()));
    let paso = |nombre: &str, t: R<HANDLE>, esc: &str, args: &str| {
        let r = t.and_then(|t| lanzar(t, esc, args));
        anota(n, &format!("{nombre}: {r:?}"));
    };
    paso("agente de usuario", testigo_usuario(sesion), r"winsta0\default", "agente 1-usuario");
    paso("agente del sistema", testigo_sistema(sesion), r"winsta0\default", "agente 2-sistema");
    paso("bloquear", testigo_usuario(sesion), r"winsta0\default", "bloquear");
    std::thread::sleep(Duration::from_secs(6));
    anota(n, &format!("sesiones tras bloquear {:?}", sesiones()));
    paso("usuario, con la pantalla bloqueada", testigo_usuario(sesion), r"winsta0\default", "agente 3-usuario-bloqueado");
    paso("sistema, con la pantalla bloqueada", testigo_sistema(sesion), r"winsta0\winlogon", "agente 4-sistema-bloqueado");
    paso("teclear la contrasena", testigo_sistema(sesion), r"winsta0\winlogon", "teclear");
    std::thread::sleep(Duration::from_secs(8));
    paso("sistema, despues de teclear", testigo_sistema(sesion), r"winsta0\default", "agente 6-sistema-despues");
    paso("usuario, despues de teclear", testigo_usuario(sesion), r"winsta0\default", "agente 7-usuario-despues");
    anota(n, "fin");
}

// ---------- agente: mira y toca el escritorio activo
fn nombre_escritorio(d: HDESK) -> String {
    let mut b = [0u16; 128];
    unsafe { let _ = GetUserObjectInformationW(HANDLE(d.0), UOI_NAME, Some(b.as_mut_ptr().cast()), 256, None); }
    String::from_utf16_lossy(&b).trim_end_matches('\0').to_owned()
}
fn al_activo(n: &str) -> R<()> {
    unsafe {
        let d = OpenInputDesktop(DESKTOP_CONTROL_FLAGS(0), false, DESKTOP_ACCESS_FLAGS(0x1000_0000)).map_err(e("OpenInputDesktop"))?;
        anota(n, &format!("escritorio activo: {}", nombre_escritorio(d)));
        SetThreadDesktop(d).map_err(e("SetThreadDesktop"))
    }
}
/// Guarda una miniatura y cuenta cuantos pixeles no son negros.
fn guarda(nombre: &str, px: &[u8], paso: usize, w: usize, h: usize) -> String {
    let (mw, mh) = (480, 480 * h / w);
    let mut bmp = Vec::new();
    bmp.extend_from_slice(b"BM");
    for v in [54 + (mw * mh * 4) as u32, 0, 54, 40, mw as u32, (-(mh as i32)) as u32] { bmp.extend_from_slice(&v.to_le_bytes()); }
    bmp.extend_from_slice(&[1, 0, 32, 0]);
    bmp.extend_from_slice(&[0; 24]);
    let mut vivos = 0;
    for y in 0..mh { for x in 0..mw {
        let i = (y * h / mh) * paso + (x * w / mw) * 4;
        let p = &px[i..i + 3];
        if p.iter().any(|c| *c > 8) { vivos += 1; }
        bmp.extend_from_slice(&[p[0], p[1], p[2], 255]);
    } }
    let _ = std::fs::write(format!("{DIR}\\{nombre}.bmp"), bmp);
    format!("{w}x{h}, {}% con algo dibujado", vivos * 100 / (mw * mh))
}
fn duplicar(nombre: &str) -> R<String> {
    unsafe {
        let fab: IDXGIFactory1 = CreateDXGIFactory1().map_err(e("fabrica"))?;
        let mut fallos = String::new();
        for i in 0.. {
            let Ok(ad) = fab.EnumAdapters1(i) else { break };
            for j in 0.. {
                let Ok(sal) = ad.EnumOutputs(j) else { break };
                match duplicar_en(nombre, &ad, &sal) { Ok(t) => return Ok(t), Err(x) => fallos += &format!("[{i}.{j} {x}] ") }
            }
        }
        Err(format!("ninguna salida sirvio {fallos}"))
    }
}
unsafe fn duplicar_en(nombre: &str, ad: &IDXGIAdapter1, sal: &IDXGIOutput) -> R<String> { unsafe {
    let (mut dev, mut ctx) = (None, None);
    D3D11CreateDevice(ad, D3D_DRIVER_TYPE_UNKNOWN, HMODULE::default(), D3D11_CREATE_DEVICE_BGRA_SUPPORT, None, D3D11_SDK_VERSION, Some(&mut dev), None, Some(&mut ctx)).map_err(e("D3D11"))?;
    let (dev, ctx) = (dev.ok_or("sin dispositivo")?, ctx.ok_or("sin contexto")?);
    let dup = sal.cast::<IDXGIOutput1>().map_err(e("salida"))?.DuplicateOutput(&dev).map_err(e("DuplicateOutput"))?;
    let mut ultimo = String::from("sin fotograma");
    for vuelta in 0..10 {
        // Un movimiento minimo obliga a Windows a dar un fotograma.
        raton(3, 3);
        let (mut info, mut res) = (DXGI_OUTDUPL_FRAME_INFO::default(), None);
        if let Err(x) = dup.AcquireNextFrame(500, &mut info, &mut res) { ultimo = format!("AcquireNextFrame: {x}"); continue; }
        let tex: ID3D11Texture2D = res.ok_or("sin recurso")?.cast().map_err(e("textura"))?;
        if info.LastPresentTime == 0 && vuelta < 9 { let _ = dup.ReleaseFrame(); ultimo = "solo cursor".into(); continue; }
        let mut d = D3D11_TEXTURE2D_DESC::default();
        tex.GetDesc(&mut d);
        d.Usage = D3D11_USAGE_STAGING; d.BindFlags = 0; d.MiscFlags = 0; d.CPUAccessFlags = D3D11_CPU_ACCESS_READ.0 as u32;
        let mut copia = None;
        dev.CreateTexture2D(&d, None, Some(&mut copia)).map_err(e("copia"))?;
        let copia = copia.ok_or("sin copia")?;
        ctx.CopyResource(&copia, &tex);
        let mut m = D3D11_MAPPED_SUBRESOURCE::default();
        ctx.Map(&copia, 0, D3D11_MAP_READ, 0, Some(&mut m)).map_err(e("leer"))?;
        let px = std::slice::from_raw_parts(m.pData.cast::<u8>(), m.RowPitch as usize * d.Height as usize);
        return Ok(guarda(&format!("{nombre}-duplicacion"), px, m.RowPitch as usize, d.Width as usize, d.Height as usize));
    }
    Err(ultimo)
} }
fn gdi(nombre: &str) -> R<String> {
    unsafe {
        let (w, h) = (GetSystemMetrics(SM_CXSCREEN), GetSystemMetrics(SM_CYSCREEN));
        let p = GetDC(None);
        let m = CreateCompatibleDC(Some(p));
        let b = CreateCompatibleBitmap(p, w, h);
        SelectObject(m, b.into());
        BitBlt(m, 0, 0, w, h, Some(p), 0, 0, SRCCOPY).map_err(e("BitBlt"))?;
        let mut bi = BITMAPINFO { bmiHeader: BITMAPINFOHEADER { biSize: 40, biWidth: w, biHeight: -h, biPlanes: 1, biBitCount: 32, ..Default::default() }, ..Default::default() };
        let mut px = vec![0u8; (w * h * 4) as usize];
        if GetDIBits(m, b, 0, h as u32, Some(px.as_mut_ptr().cast()), &mut bi, DIB_RGB_COLORS) == 0 { return Err("GetDIBits".into()); }
        Ok(guarda(&format!("{nombre}-gdi"), &px, w as usize * 4, w as usize, h as usize))
    }
}
fn raton(dx: i32, dy: i32) -> u32 {
    let i = INPUT { r#type: INPUT_MOUSE, Anonymous: INPUT_0 { mi: MOUSEINPUT { dx, dy, dwFlags: MOUSEEVENTF_MOVE, ..Default::default() } } };
    unsafe { SendInput(&[i], size_of::<INPUT>() as i32) }
}
fn cursor() -> R<(i32, i32)> {
    let mut p = POINT::default();
    unsafe { GetCursorPos(&mut p) }.map_err(e("GetCursorPos"))?;
    Ok((p.x, p.y))
}
fn agente(n: &str) {
    let mut s = 0;
    unsafe { let _ = ProcessIdToSessionId(std::process::id(), &mut s); }
    anota(n, &format!("== {} en la sesion {s}", orden("whoami", &[])));
    anota(n, &format!("pasar al escritorio activo: {:?}", al_activo(n)));
    let antes = cursor();
    let enviados = raton(40, 25);
    std::thread::sleep(Duration::from_millis(200));
    anota(n, &format!("raton: aceptados {enviados}, {antes:?} -> {:?}", cursor()));
    anota(n, &format!("Desktop Duplication: {:?}", duplicar(n)));
    anota(n, &format!("GDI: {:?}", gdi(n)));
}
fn tecla(vk: u16, unicode: u16, arriba: bool) {
    let mut f = if unicode == 0 { KEYBD_EVENT_FLAGS(0) } else { KEYEVENTF_UNICODE };
    if arriba { f |= KEYEVENTF_KEYUP; }
    let i = INPUT { r#type: INPUT_KEYBOARD, Anonymous: INPUT_0 { ki: KEYBDINPUT { wVk: VIRTUAL_KEY(vk), wScan: unicode, dwFlags: f, ..Default::default() } } };
    unsafe { SendInput(&[i], size_of::<INPUT>() as i32); }
    std::thread::sleep(Duration::from_millis(40));
}
/// Teclea la contrasena de usar y tirar que puso el guion de la prueba.
fn teclear() {
    let n = "5-teclear";
    anota(n, &format!("{:?}", al_activo(n)));
    let clave = std::fs::read_to_string(format!("{DIR}\\clave-de-prueba")).unwrap_or_default();
    tecla(0x1B, 0, false); tecla(0x1B, 0, true);
    std::thread::sleep(Duration::from_secs(2));
    tecla(0x0D, 0, false); tecla(0x0D, 0, true);
    std::thread::sleep(Duration::from_secs(3));
    anota(n, &format!("antes de teclear: {:?}", gdi("5a")));
    for c in clave.trim().encode_utf16() { tecla(0, c, false); tecla(0, c, true); }
    anota(n, &format!("tecleada: {:?}", gdi("5b")));
    tecla(0x0D, 0, false); tecla(0x0D, 0, true);
    std::thread::sleep(Duration::from_secs(4));
    anota(n, &format!("despues: {:?}", al_activo(n)));
}

// ---------- servicio
unsafe extern "system" fn mando(_: u32) {}
unsafe extern "system" fn servicio(_: u32, _: *mut PWSTR) {
    let modo = std::env::args().nth(2).unwrap_or_default();
    unsafe {
        let nombre = ancho("sonda");
        let Ok(h) = RegisterServiceCtrlHandlerW(PCWSTR(nombre.as_ptr()), Some(mando)) else { return };
        let mut st = SERVICE_STATUS { dwServiceType: SERVICE_WIN32_OWN_PROCESS, dwCurrentState: SERVICE_RUNNING, ..Default::default() };
        let _ = SetServiceStatus(h, &st);
        if modo == "nucleo" { nucleo() } else { supervisor() }
        st.dwCurrentState = SERVICE_STOPPED;
        let _ = SetServiceStatus(h, &st);
    }
}
fn main() {
    let a: Vec<String> = std::env::args().collect();
    match a.get(1).map(String::as_str) {
        Some("servicio") => unsafe {
            let mut n = ancho("sonda");
            let t = [SERVICE_TABLE_ENTRYW { lpServiceName: PWSTR(n.as_mut_ptr()), lpServiceProc: Some(servicio) }, SERVICE_TABLE_ENTRYW::default()];
            let _ = StartServiceCtrlDispatcherW(t.as_ptr());
        },
        Some("agente") => agente(&a[2]),
        Some("teclear") => teclear(),
        Some("bloquear") => { let r = unsafe { windows::Win32::System::Shutdown::LockWorkStation() }; anota("supervisor", &format!("LockWorkStation {r:?}")); }
        Some("descifrar") => println!("descifrar con otra cuenta: {:?}", std::fs::read(&a[2]).map_err(|x| x.to_string()).and_then(|b| dpapi(&b, false)).map(|_| "SE PUDO")),
        _ => eprintln!("servicio|agente|teclear|bloquear|descifrar"),
    }
}
