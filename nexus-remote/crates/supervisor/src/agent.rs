//! Un agente: lanzarlo en la sesion de la pantalla, y saber si sigue siendo el suyo.

// La API de Windows es insegura para Rust. Cada bloque lleva su motivo.
#![allow(unsafe_code)]

use std::ffi::c_void;
use std::os::windows::io::{AsRawHandle, FromRawHandle, OwnedHandle};
use std::time::{Duration, Instant};

use nexus_local_channel::Sid;
use windows::Win32::Foundation::{ERROR_NO_TOKEN, HANDLE, WAIT_TIMEOUT, WIN32_ERROR};
use windows::Win32::System::Environment::{CreateEnvironmentBlock, DestroyEnvironmentBlock};
use windows::Win32::System::JobObjects::{
    AssignProcessToJobObject, CreateJobObjectW, JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
    JOBOBJECT_EXTENDED_LIMIT_INFORMATION, JobObjectExtendedLimitInformation,
    SetInformationJobObject,
};
use windows::Win32::System::RemoteDesktop::{WTSGetActiveConsoleSessionId, WTSQueryUserToken};
use windows::Win32::System::Threading::{
    CREATE_NO_WINDOW, CREATE_SUSPENDED, CREATE_UNICODE_ENVIRONMENT, CreateProcessAsUserW,
    PROCESS_INFORMATION, ResumeThread, STARTUPINFOW, WaitForSingleObject,
};
use windows::core::{HSTRING, PCWSTR, PWSTR};

/// El programa, que tiene que estar junto a este.
const PROGRAM: &str = "nexus-agente.exe";
/// Lo que devuelve Windows si no hay ninguna sesion en la pantalla.
const NO_SESSION: u32 = u32::MAX;

/// Un agente en marcha. Al soltarlo, se termina.
pub struct Agent {
    process: OwnedHandle,
    pid: u32,
    session: u32,
    started: Instant,
    /// Windows termina lo que hay dentro al cerrarse, aunque este programa se caiga.
    _job: OwnedHandle,
}

impl Agent {
    /// Lanza uno en la sesion de la pantalla, si es la de `owner`.
    ///
    /// El motivo de que no se pueda es para el registro: lo normal es que no haya nadie.
    pub fn launch(owner: &Sid) -> Result<Self, String> {
        let session = console();
        if session == NO_SESSION {
            return Err("no hay ninguna sesion en la pantalla".to_owned());
        }
        let token = user_token(session)?;
        let user = Sid::of_token(HANDLE(token.as_raw_handle())).map_err(|e| e.to_string())?;
        if user != *owner {
            return Err("la sesion de la pantalla es de otra persona".to_owned());
        }
        let job = job().map_err(|e| format!("no se puede preparar: {e}"))?;
        let (process, pid) = start(&token, &job)?;
        Ok(Self {
            process,
            pid,
            session,
            started: Instant::now(),
            _job: job,
        })
    }

    pub const fn pid(&self) -> u32 {
        self.pid
    }

    pub fn age(&self) -> Duration {
        self.started.elapsed()
    }

    pub fn is_running(&self) -> bool {
        // SAFETY: el manejador es nuestro. Sin espera: solo pregunta.
        unsafe { WaitForSingleObject(HANDLE(self.process.as_raw_handle()), 0) == WAIT_TIMEOUT }
    }

    /// Si sigue en marcha y en la sesion que se ve en la pantalla.
    pub fn belongs(&self) -> bool {
        self.is_running() && self.session == console()
    }
}

fn console() -> u32 {
    // SAFETY: no recibe nada.
    unsafe { WTSGetActiveConsoleSessionId() }
}

fn user_token(session: u32) -> Result<OwnedHandle, String> {
    let mut token = HANDLE::default();
    // SAFETY: deja en `token` un manejador nuevo, que pasa a ser del que se devuelve.
    unsafe { WTSQueryUserToken(session, &raw mut token) }.map_err(|error| {
        if WIN32_ERROR::from_error(&error) == Some(ERROR_NO_TOKEN) {
            "nadie ha iniciado sesion".to_owned()
        } else {
            format!("no se sabe de quien es la sesion: {error}")
        }
    })?;
    // SAFETY: es nuevo y no lo tiene nadie mas.
    Ok(unsafe { OwnedHandle::from_raw_handle(token.0) })
}

fn job() -> windows::core::Result<OwnedHandle> {
    let mut limits = JOBOBJECT_EXTENDED_LIMIT_INFORMATION::default();
    limits.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
    // SAFETY: el manejador es nuevo y pasa a ser de `job`; `limits` vive durante la
    // llamada, a la que se le dice su tamano.
    unsafe {
        let job = OwnedHandle::from_raw_handle(CreateJobObjectW(None, PCWSTR::null())?.0);
        SetInformationJobObject(
            HANDLE(job.as_raw_handle()),
            JobObjectExtendedLimitInformation,
            (&raw const limits).cast::<c_void>(),
            size_of_val(&limits) as u32,
        )?;
        Ok(job)
    }
}

/// Crea el proceso parado, lo mete en `job` y lo deja correr.
fn start(token: &OwnedHandle, job: &OwnedHandle) -> Result<(OwnedHandle, u32), String> {
    let here = std::env::current_exe().map_err(|e| e.to_string())?;
    let folder = here
        .parent()
        .ok_or("este programa no esta en ninguna carpeta")?;
    let program = folder.join(PROGRAM);
    let mut line: Vec<u16> = format!("\"{}\"", program.display())
        .encode_utf16()
        .chain([0])
        .collect();
    let mut desktop: Vec<u16> = r"winsta0\default".encode_utf16().chain([0]).collect();
    let startup = STARTUPINFOW {
        cb: size_of::<STARTUPINFOW>() as u32,
        lpDesktop: PWSTR(desktop.as_mut_ptr()),
        ..Default::default()
    };
    let mut made = PROCESS_INFORMATION::default();
    let token = HANDLE(token.as_raw_handle());
    let environment = Environment::of(token)?;
    // SAFETY: todo lo que se pasa vive durante la llamada. El programa va por su ruta
    // entera, y los dos manejadores que deja en `made` son nuevos.
    let (process, thread) = unsafe {
        CreateProcessAsUserW(
            Some(token),
            &HSTRING::from(program.as_path()),
            Some(PWSTR(line.as_mut_ptr())),
            None,
            None,
            false,
            CREATE_SUSPENDED | CREATE_UNICODE_ENVIRONMENT | CREATE_NO_WINDOW,
            Some(environment.0),
            &HSTRING::from(folder),
            &raw const startup,
            &raw mut made,
        )
        .map_err(|e| format!("no se puede lanzar el agente: {e}"))?;
        (
            OwnedHandle::from_raw_handle(made.hProcess.0),
            OwnedHandle::from_raw_handle(made.hThread.0),
        )
    };
    // SAFETY: los manejadores son nuestros. Si no entra en el grupo no se deja correr:
    // podria quedarse cuando este programa ya no este.
    unsafe {
        let process = HANDLE(process.as_raw_handle());
        if let Err(error) = AssignProcessToJobObject(HANDLE(job.as_raw_handle()), process) {
            let _ = windows::Win32::System::Threading::TerminateProcess(process, 1);
            return Err(format!("no se puede vigilar al agente: {error}"));
        }
        ResumeThread(HANDLE(thread.as_raw_handle()));
    }
    Ok((process, made.dwProcessId))
}

/// Las variables de entorno de la persona.
struct Environment(*const c_void);

impl Environment {
    fn of(token: HANDLE) -> Result<Self, String> {
        let mut block = std::ptr::null_mut();
        // SAFETY: deja en `block` memoria suya, que se libera en `drop`.
        unsafe { CreateEnvironmentBlock(&raw mut block, Some(token), false) }
            .map_err(|e| format!("no se sabe el entorno de la persona: {e}"))?;
        Ok(Self(block))
    }
}

impl Drop for Environment {
    fn drop(&mut self) {
        // SAFETY: es el bloque que dio Windows, y se libera una sola vez.
        let _ = unsafe { DestroyEnvironmentBlock(self.0) };
    }
}
