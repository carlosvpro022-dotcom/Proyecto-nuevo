//! Sonda de la fase 2: el canal local del producto entre dos servicios y un agente de verdad.
//! Solo para una maquina de usar y tirar.
use std::ffi::c_void;
use std::io::Write;
use std::time::Duration;
use nexus_local_channel::{Channel, Expected, Listener, Sid, connect};
use serde::{Deserialize, Serialize};
use windows::Win32::Foundation::*;
use windows::Win32::Security::*;
use windows::Win32::System::Environment::*;
use windows::Win32::System::RemoteDesktop::*;
use windows::Win32::System::Services::*;
use windows::Win32::System::Threading::*;
use windows::core::{PCWSTR, PWSTR};

#[derive(Debug, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
enum M { Lanzado { pid: u32, cuenta: String }, Hola { pid: u32, cuenta: String }, Recibido }
const SUP: &str = "NexusRemote.sonda.supervisor";
const AGE: &str = "NexusRemote.sonda.agente";
const T: Duration = Duration::from_secs(20);

fn anota(quien: &str, linea: &str) {
    if let Ok(mut f) = std::fs::OpenOptions::new().create(true).append(true).open(format!("C:\\sonda\\{quien}.txt")) { let _ = writeln!(f, "{linea}"); }
}
fn ancho(s: &str) -> Vec<u16> { s.encode_utf16().chain(Some(0)).collect() }
fn yo() -> String { Sid::of_this_process().map_or_else(|x| x.to_string(), |s| s.as_str().to_owned()) }
macro_rules! paso { ($q:expr, $n:expr, $r:expr) => { match $r { Ok(v) => v, Err(x) => { anota($q, &format!("FALLA {}: {x}", $n)); return; } } } }

async fn nucleo() {
    let q = "canal-nucleo";
    anota(q, &format!("cuenta {}", yo()));
    let mut l = paso!(q, "abrir el del supervisor", Listener::open(SUP, &[Sid::system()]));
    let p = paso!(q, "esperar al supervisor", l.accept(&Expected::Service("sonda-super".into())).await);
    let mut c = Channel::<_, M, M>::new(p, 1024);
    let m = paso!(q, "leer al supervisor", c.recv().await);
    anota(q, &format!("el supervisor dice {m:?}"));
    let Some(M::Lanzado { pid, cuenta }) = m else { return };
    let cuenta = paso!(q, "cuenta", Sid::parse(&cuenta));
    let mut a = paso!(q, "abrir el del agente", Listener::open(AGE, &[cuenta]));
    paso!(q, "contestar", c.send(&M::Recibido).await);
    let p = paso!(q, "esperar al agente", a.accept(&Expected::Process(pid)).await);
    let mut d = Channel::<_, M, M>::new(p, 1024);
    anota(q, &format!("el agente dice {:?}; se esperaba {pid}", paso!(q, "leer al agente", d.recv().await)));
    paso!(q, "contestar al agente", d.send(&M::Recibido).await);
    anota(q, &format!("el agente cierra: {:?}", d.recv().await));
}
fn lanzar(modo: &str) -> Result<(HANDLE, u32), String> {
    let exe = std::env::current_exe().map_err(|x| x.to_string())?;
    let mut linea = ancho(&format!("\"{}\" {modo}", exe.display()));
    let mut esc = ancho(r"winsta0\default");
    let si = STARTUPINFOW { cb: size_of::<STARTUPINFOW>() as u32, lpDesktop: PWSTR(esc.as_mut_ptr()), ..Default::default() };
    let mut pi = PROCESS_INFORMATION::default();
    unsafe {
        let mut t = HANDLE::default();
        WTSQueryUserToken(WTSGetActiveConsoleSessionId(), &mut t).map_err(|x| x.to_string())?;
        let mut env: *mut c_void = std::ptr::null_mut();
        let _ = CreateEnvironmentBlock(&mut env, Some(t), false);
        CreateProcessAsUserW(Some(t), PCWSTR::null(), Some(PWSTR(linea.as_mut_ptr())), None, None, false,
            CREATE_UNICODE_ENVIRONMENT | CREATE_NO_WINDOW, Some(env.cast_const()), PCWSTR::null(), &si, &mut pi).map_err(|x| x.to_string())?;
    }
    Ok((pi.hProcess, pi.dwProcessId))
}
async fn supervisor() {
    let q = "canal-supervisor";
    anota(q, &format!("cuenta {}", yo()));
    let p = paso!(q, "entrar al nucleo", connect(SUP, &Expected::Service("sonda-nucleo".into()), T).await);
    let mut c = Channel::<_, M, M>::new(p, 1024);
    // El intruso sale antes: misma cuenta y mismo programa que el agente, pero nadie lo anuncia.
    let (h1, intruso) = paso!(q, "lanzar al intruso", lanzar("intruso"));
    tokio::time::sleep(Duration::from_secs(1)).await;
    let (h2, pid) = paso!(q, "lanzar al agente", lanzar("agente-tarde"));
    anota(q, &format!("intruso {intruso}, agente {pid}"));
    let cuenta = std::env::args().nth(3).unwrap_or_default();
    paso!(q, "anunciar", c.send(&M::Lanzado { pid, cuenta }).await);
    anota(q, &format!("el nucleo contesta {:?}", c.recv().await));
    for h in [h1, h2] { unsafe { let r = WaitForSingleObject(h, 30_000); let mut k = 0; let _ = GetExitCodeProcess(h, &mut k); anota(q, &format!("termina: {r:?} codigo {k}")); } }
}
async fn agente(q: &str) {
    anota(q, &format!("cuenta {} proceso {}", yo(), std::process::id()));
    if q == "canal-intruso" {
        anota(q, &format!("entrar al del supervisor: {:?}", connect(SUP, &Expected::Service("sonda-nucleo".into()), Duration::from_secs(2)).await.map(|_| "ENTRO").map_err(|x| x.to_string())));
    } else { tokio::time::sleep(Duration::from_secs(3)).await; }
    if q == "canal-intruso" {
        // Espera a que exista y prueba a crear otra igual, para ponerse en lugar del nucleo.
        for _ in 0..200 {
            let r = tokio::net::windows::named_pipe::ServerOptions::new().first_pipe_instance(true).create(format!(r"\\.\pipe\{AGE}"));
            if let Err(x) = r { anota(q, &format!("el canal del agente ya existe ({x})")); break; }
            drop(r); tokio::time::sleep(Duration::from_millis(50)).await;
        }
        anota(q, &format!("crear otra igual: {:?}", tokio::net::windows::named_pipe::ServerOptions::new().create(format!(r"\\.\pipe\{AGE}")).map(|_| "PUDO").map_err(|x| x.to_string())));
    }
    let p = paso!(q, "entrar al del agente", connect(AGE, &Expected::Service("sonda-nucleo".into()), T).await);
    let mut c = Channel::<_, M, M>::new(p, 1024);
    anota(q, &format!("saludar: {:?}", c.send(&M::Hola { pid: std::process::id(), cuenta: yo() }).await.map_err(|x| x.to_string())));
    anota(q, &format!("contestan: {:?}", c.recv().await.map_err(|x| x.to_string())));
}
fn corre(modo: &str) {
    let rt = tokio::runtime::Builder::new_current_thread().enable_all().build().unwrap();
    rt.block_on(async { let _ = tokio::time::timeout(Duration::from_secs(60), async { match modo {
        "nucleo" => nucleo().await, "supervisor" => supervisor().await,
        "intruso" => agente("canal-intruso").await, _ => agente("canal-agente").await } }).await; });
}
unsafe extern "system" fn mando(_: u32) {}
unsafe extern "system" fn servicio(_: u32, _: *mut PWSTR) {
    unsafe {
        let n = ancho("sonda");
        let Ok(h) = RegisterServiceCtrlHandlerW(PCWSTR(n.as_ptr()), Some(mando)) else { return };
        let mut st = SERVICE_STATUS { dwServiceType: SERVICE_WIN32_OWN_PROCESS, dwCurrentState: SERVICE_RUNNING, ..Default::default() };
        let _ = SetServiceStatus(h, &st);
        corre(&std::env::args().nth(2).unwrap_or_default());
        st.dwCurrentState = SERVICE_STOPPED;
        let _ = SetServiceStatus(h, &st);
    }
}
fn main() {
    match std::env::args().nth(1).as_deref() {
        Some("servicio") => unsafe {
            let mut n = ancho("sonda");
            let t = [SERVICE_TABLE_ENTRYW { lpServiceName: PWSTR(n.as_mut_ptr()), lpServiceProc: Some(servicio) }, SERVICE_TABLE_ENTRYW::default()];
            let _ = StartServiceCtrlDispatcherW(t.as_ptr());
        },
        Some(m) => corre(m),
        None => println!("sonda del canal"),
    }
}
