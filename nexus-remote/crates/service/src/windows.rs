//! Hablar con el administrador de servicios de Windows, y pedir permiso a la persona.

// La API de Windows es insegura para Rust. Cada bloque lleva su motivo.
#![allow(unsafe_code)]

use std::ffi::{OsString, c_void};
use std::io;
use std::os::windows::ffi::OsStringExt as _;
use std::path::{Path, PathBuf};
use std::sync::OnceLock;

use tokio::sync::watch;
use windows::Win32::Foundation::{
    ERROR_CALL_NOT_IMPLEMENTED, ERROR_SERVICE_SPECIFIC_ERROR, NO_ERROR,
};
use windows::Win32::System::Com::CoTaskMemFree;
use windows::Win32::System::Services::{
    CloseServiceHandle, OpenSCManagerW, OpenServiceW, RegisterServiceCtrlHandlerExW,
    SC_MANAGER_CONNECT, SERVICE_ACCEPT_SESSIONCHANGE, SERVICE_ACCEPT_SHUTDOWN, SERVICE_ACCEPT_STOP,
    SERVICE_CONTROL_INTERROGATE, SERVICE_CONTROL_SESSIONCHANGE, SERVICE_CONTROL_SHUTDOWN,
    SERVICE_CONTROL_STOP, SERVICE_QUERY_STATUS, SERVICE_RUNNING, SERVICE_START_PENDING,
    SERVICE_STATUS, SERVICE_STATUS_CURRENT_STATE, SERVICE_STATUS_HANDLE, SERVICE_STOP_PENDING,
    SERVICE_STOPPED, SERVICE_TABLE_ENTRYW, SERVICE_WIN32_OWN_PROCESS, SetServiceStatus,
    StartServiceCtrlDispatcherW,
};
use windows::Win32::UI::Shell::{
    FOLDERID_ProgramData, FOLDERID_ProgramFiles, FOLDERID_System, KF_FLAG_DEFAULT,
    SHGetKnownFolderPath, ShellExecuteW,
};
use windows::Win32::UI::WindowsAndMessaging::SW_SHOWNORMAL;
use windows::core::{HSTRING, PWSTR, w};

/// Lo que puede tardar en parar, segun se le dice a Windows.
const STOP_HINT_MS: u32 = 15_000;

/// De lo que avisa Windows mientras el servicio corre.
#[derive(Debug, Clone)]
pub struct Events {
    /// Pasa a `true` cuando hay que parar.
    pub stop: watch::Receiver<bool>,
    /// Cambia cuando alguien inicia, cierra, bloquea o cambia de sesion.
    pub sessions: watch::Receiver<u64>,
}

impl Events {
    /// Espera a que haya que parar.
    pub async fn stopped(&mut self) {
        // Solo falla si ya no queda quien avise, y vive lo que el programa.
        let _ = self.stop.wait_for(|stop| *stop).await;
    }
}

struct Service {
    name: HSTRING,
    body: fn(Events) -> Result<(), String>,
    stop: watch::Sender<bool>,
    sessions: watch::Sender<u64>,
    handle: OnceLock<Status>,
}

/// Windows solo admite funciones sueltas, sin nada con ellas: el servicio tiene que estar
/// en algun sitio conocido.
static SERVICE: OnceLock<Service> = OnceLock::new();

/// Si existe un servicio con este nombre, este en marcha o no.
#[must_use]
pub fn is_installed(name: &str) -> bool {
    // SAFETY: los nombres viven durante las llamadas, y cada manejador se cierra una vez.
    unsafe {
        let Ok(manager) = OpenSCManagerW(None, None, SC_MANAGER_CONNECT) else {
            return false;
        };
        let service = OpenServiceW(manager, &HSTRING::from(name), SERVICE_QUERY_STATUS);
        let _ = CloseServiceHandle(manager);
        service.is_ok_and(|service| CloseServiceHandle(service).is_ok())
    }
}

/// Una carpeta de Windows.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Place {
    /// `Archivos de programa`.
    Programs,
    /// `ProgramData`.
    Data,
    /// `System32`.
    System,
}

impl Place {
    /// Donde esta, preguntandoselo a Windows.
    ///
    /// No a las variables de entorno: las cambia cualquier programa de la persona, y quien
    /// pregunta corre como administrador.
    ///
    /// # Errors
    ///
    /// Si Windows no lo dice.
    pub fn path(self) -> io::Result<PathBuf> {
        let id = match self {
            Self::Programs => &FOLDERID_ProgramFiles,
            Self::Data => &FOLDERID_ProgramData,
            Self::System => &FOLDERID_System,
        };
        // SAFETY: el identificador es constante; el texto que deja Windows se copia y se
        // libera una sola vez.
        unsafe {
            let text = SHGetKnownFolderPath(id, KF_FLAG_DEFAULT, None).map_err(io::Error::from)?;
            let path = PathBuf::from(OsString::from_wide(text.as_wide()));
            CoTaskMemFree(Some(text.0.cast_const().cast()));
            Ok(path)
        }
    }
}

/// Abre `program` como administrador. Windows se lo pregunta a la persona.
///
/// # Errors
///
/// Si no se encuentra, o la persona dice que no.
pub fn open_as_admin(program: &Path, args: &str) -> io::Result<()> {
    // SAFETY: los textos viven durante la llamada. Lo que devuelve no es un manejador de
    // verdad: por encima de 32 es que salio bien.
    let result = unsafe {
        ShellExecuteW(
            None,
            w!("runas"),
            &HSTRING::from(program),
            &HSTRING::from(args),
            None,
            SW_SHOWNORMAL,
        )
    };
    if result.0 as usize > 32 {
        Ok(())
    } else {
        Err(io::Error::last_os_error())
    }
}

/// Con lo que se le cuenta a Windows como va.
struct Status(SERVICE_STATUS_HANDLE);

// SAFETY: es un numero que Windows admite desde cualquier hilo y que no se cierra.
unsafe impl Send for Status {}
// SAFETY: lo mismo.
unsafe impl Sync for Status {}

impl Status {
    fn set(&self, state: SERVICE_STATUS_CURRENT_STATE, failed: bool) {
        let waiting = [SERVICE_START_PENDING, SERVICE_STOP_PENDING].contains(&state);
        let status = SERVICE_STATUS {
            dwServiceType: SERVICE_WIN32_OWN_PROCESS,
            dwCurrentState: state,
            dwControlsAccepted: if state == SERVICE_RUNNING {
                SERVICE_ACCEPT_STOP | SERVICE_ACCEPT_SHUTDOWN | SERVICE_ACCEPT_SESSIONCHANGE
            } else {
                0
            },
            dwWin32ExitCode: if failed {
                ERROR_SERVICE_SPECIFIC_ERROR.0
            } else {
                NO_ERROR.0
            },
            dwServiceSpecificExitCode: u32::from(failed),
            dwCheckPoint: 0,
            dwWaitHint: if waiting { STOP_HINT_MS } else { 0 },
        };
        // SAFETY: `status` vive durante la llamada.
        if let Err(error) = unsafe { SetServiceStatus(self.0, &raw const status) } {
            tracing::error!(%error, "Windows no admite el estado del servicio");
        }
    }
}

/// Corre `body` como el servicio `name`, hasta que termine.
///
/// Solo funciona si lo arranca el administrador de servicios. Si `body` falla, Windows lo
/// sabe y puede volver a arrancarlo.
///
/// # Errors
///
/// Si no lo arranco el administrador de servicios, o ya se habia llamado.
pub fn run(name: &str, body: fn(Events) -> Result<(), String>) -> io::Result<()> {
    let service = Service {
        name: HSTRING::from(name),
        body,
        stop: watch::Sender::new(false),
        sessions: watch::Sender::new(0),
        handle: OnceLock::new(),
    };
    if SERVICE.set(service).is_err() {
        return Err(io::ErrorKind::AlreadyExists.into());
    }
    let mut name: Vec<u16> = name.encode_utf16().chain([0]).collect();
    let table = [
        SERVICE_TABLE_ENTRYW {
            lpServiceName: PWSTR(name.as_mut_ptr()),
            lpServiceProc: Some(main),
        },
        SERVICE_TABLE_ENTRYW::default(),
    ];
    // SAFETY: la tabla acaba en una entrada vacia y vive durante la llamada, que no
    // vuelve hasta que el servicio para.
    unsafe { StartServiceCtrlDispatcherW(table.as_ptr()) }.map_err(io::Error::from)
}

/// La entrada del servicio, en un hilo de Windows.
unsafe extern "system" fn main(_: u32, _: *mut PWSTR) {
    let Some(service) = SERVICE.get() else { return };
    // SAFETY: `control` tiene la forma que se pide, y no usa el ultimo dato.
    let handle = unsafe {
        RegisterServiceCtrlHandlerExW(&service.name, Some(control), None::<*const c_void>)
    };
    let handle = match handle {
        Ok(handle) => service.handle.get_or_init(|| Status(handle)),
        Err(error) => {
            tracing::error!(%error, "Windows no admite el servicio");
            return;
        }
    };
    handle.set(SERVICE_RUNNING, false);
    let result = (service.body)(Events {
        stop: service.stop.subscribe(),
        sessions: service.sessions.subscribe(),
    });
    if let Err(error) = &result {
        tracing::error!(%error, "el servicio no puede seguir");
    }
    handle.set(SERVICE_STOPPED, result.is_err());
}

/// Lo que manda Windows. Tiene que volver enseguida.
unsafe extern "system" fn control(control: u32, _: u32, _: *mut c_void, _: *mut c_void) -> u32 {
    let Some(service) = SERVICE.get() else {
        return ERROR_CALL_NOT_IMPLEMENTED.0;
    };
    match control {
        SERVICE_CONTROL_STOP | SERVICE_CONTROL_SHUTDOWN => {
            if let Some(handle) = service.handle.get() {
                handle.set(SERVICE_STOP_PENDING, false);
            }
            service.stop.send_replace(true);
        }
        SERVICE_CONTROL_SESSIONCHANGE => service.sessions.send_modify(|n| *n = n.wrapping_add(1)),
        SERVICE_CONTROL_INTERROGATE => {}
        _ => return ERROR_CALL_NOT_IMPLEMENTED.0,
    }
    NO_ERROR.0
}
