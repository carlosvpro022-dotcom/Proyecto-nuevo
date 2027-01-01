//! Instalar y quitar servicios, y preparar sus carpetas. Hace falta ser administrador.

// La API de Windows es insegura para Rust. Cada bloque lleva su motivo.
#![allow(unsafe_code)]

use std::ffi::c_void;
use std::io;
use std::os::windows::ffi::OsStrExt;
use std::os::windows::fs::MetadataExt;
use std::path::Path;
use std::time::{Duration, Instant};

use windows::Win32::Foundation::{
    ERROR_ALREADY_EXISTS, ERROR_SERVICE_ALREADY_RUNNING, ERROR_SERVICE_DOES_NOT_EXIST,
    ERROR_SERVICE_NOT_ACTIVE, HLOCAL, LocalFree, WIN32_ERROR,
};
use windows::Win32::Security::Authorization::{
    ConvertSidToStringSidW, ConvertStringSecurityDescriptorToSecurityDescriptorW,
    GetNamedSecurityInfoW, SDDL_REVISION_1, SE_FILE_OBJECT, SetNamedSecurityInfoW,
};
use windows::Win32::Security::{
    ACL, DACL_SECURITY_INFORMATION, GetSecurityDescriptorDacl, OWNER_SECURITY_INFORMATION,
    PROTECTED_DACL_SECURITY_INFORMATION, PSECURITY_DESCRIPTOR, PSID, SECURITY_ATTRIBUTES,
};
use windows::Win32::Storage::FileSystem::{CreateDirectoryW, FILE_ATTRIBUTE_REPARSE_POINT};
use windows::Win32::System::Com::{
    CLSCTX_INPROC_SERVER, COINIT_APARTMENTTHREADED, CoCreateInstance, CoInitializeEx,
    CoUninitialize, IPersistFile,
};
use windows::Win32::System::Registry::{HKEY_LOCAL_MACHINE, RRF_RT_REG_DWORD, RegGetValueW};
use windows::Win32::System::Services::{
    ChangeServiceConfig2W, ChangeServiceConfigW, CloseServiceHandle, ControlService,
    CreateServiceW, DeleteService, OpenSCManagerW, OpenServiceW, QueryServiceStatus, SC_ACTION,
    SC_ACTION_RESTART, SC_HANDLE, SC_MANAGER_CONNECT, SC_MANAGER_CREATE_SERVICE,
    SERVICE_ALL_ACCESS, SERVICE_AUTO_START, SERVICE_CONFIG_DESCRIPTION,
    SERVICE_CONFIG_FAILURE_ACTIONS, SERVICE_CONFIG_FAILURE_ACTIONS_FLAG,
    SERVICE_CONFIG_REQUIRED_PRIVILEGES_INFO, SERVICE_CONTROL_STOP, SERVICE_DESCRIPTIONW,
    SERVICE_ERROR_NORMAL, SERVICE_FAILURE_ACTIONS_FLAG, SERVICE_FAILURE_ACTIONSW,
    SERVICE_REQUIRED_PRIVILEGES_INFOW, SERVICE_RUNNING, SERVICE_STATUS,
    SERVICE_STATUS_CURRENT_STATE, SERVICE_STOPPED, SERVICE_WIN32_OWN_PROCESS, StartServiceW,
};
use windows::Win32::UI::Shell::{IShellLinkW, ShellLink};
use windows::core::{HSTRING, Interface as _, PCWSTR, PWSTR, w};

/// Lo que se espera a que un servicio arranque o pare.
const PATIENCE: Duration = Duration::from_secs(30);

/// Como tiene que quedar un servicio.
#[derive(Debug, Clone)]
pub struct Spec<'a> {
    /// Nombre interno.
    pub name: &'a str,
    /// El que se ve en la lista de servicios.
    pub title: &'a str,
    /// Para que es, en una frase.
    pub about: &'a str,
    /// La orden entera, con la ruta entre comillas.
    pub command: String,
    /// `LocalSystem` o `NT SERVICE\nombre`.
    pub account: String,
    /// Los unicos privilegios que tendra.
    pub privileges: &'a [&'a str],
}

/// El administrador de servicios, con permiso para crear.
pub struct Manager(SC_HANDLE);

/// Un servicio que existe.
struct Service(SC_HANDLE);

impl Drop for Manager {
    fn drop(&mut self) {
        // SAFETY: es nuestro y se cierra una sola vez.
        let _ = unsafe { CloseServiceHandle(self.0) };
    }
}

impl Drop for Service {
    fn drop(&mut self) {
        // SAFETY: es nuestro y se cierra una sola vez.
        let _ = unsafe { CloseServiceHandle(self.0) };
    }
}

impl Manager {
    /// # Errors
    ///
    /// `PermissionDenied` si el programa no se abrio como administrador.
    pub fn open() -> io::Result<Self> {
        let access = SC_MANAGER_CONNECT | SC_MANAGER_CREATE_SERVICE;
        // SAFETY: no recibe memoria nuestra.
        unsafe { OpenSCManagerW(None, None, access) }
            .map(Self)
            .map_err(code)
    }

    fn service(&self, name: &str) -> io::Result<Option<Service>> {
        // SAFETY: el nombre vive durante la llamada.
        match unsafe { OpenServiceW(self.0, &HSTRING::from(name), SERVICE_ALL_ACCESS) } {
            Ok(handle) => Ok(Some(Service(handle))),
            Err(error) if is(&error, ERROR_SERVICE_DOES_NOT_EXIST) => Ok(None),
            Err(error) => Err(code(error)),
        }
    }

    fn existing(&self, name: &str) -> io::Result<Service> {
        self.service(name)?
            .ok_or_else(|| io::Error::new(io::ErrorKind::NotFound, format!("no existe {name}")))
    }

    /// Lo crea, o deja como se pide el que ya habia. Arranca con Windows y, si se cae,
    /// Windows lo vuelve a arrancar.
    ///
    /// # Errors
    ///
    /// Si Windows no lo admite.
    pub fn install(&self, spec: &Spec) -> io::Result<()> {
        let (name, title) = (HSTRING::from(spec.name), HSTRING::from(spec.title));
        let command = HSTRING::from(spec.command.as_str());
        let account = HSTRING::from(spec.account.as_str());
        let service = if let Some(service) = self.service(spec.name)? {
            // SAFETY: los textos viven durante la llamada.
            unsafe {
                ChangeServiceConfigW(
                    service.0,
                    SERVICE_WIN32_OWN_PROCESS,
                    SERVICE_AUTO_START,
                    SERVICE_ERROR_NORMAL,
                    &command,
                    None,
                    None,
                    None,
                    &account,
                    None,
                    &title,
                )
            }
            .map_err(code)?;
            service
        } else {
            // SAFETY: los textos viven durante la llamada, y el manejador es nuevo.
            unsafe {
                CreateServiceW(
                    self.0,
                    &name,
                    &title,
                    SERVICE_ALL_ACCESS,
                    SERVICE_WIN32_OWN_PROCESS,
                    SERVICE_AUTO_START,
                    SERVICE_ERROR_NORMAL,
                    &command,
                    None,
                    None,
                    None,
                    &account,
                    None,
                )
            }
            .map(Service)
            .map_err(code)?
        };
        service.describe(spec)
    }

    /// Lo arranca y espera a que este en marcha.
    ///
    /// # Errors
    ///
    /// Si no arranca a tiempo.
    pub fn start(&self, name: &str) -> io::Result<()> {
        let service = self.existing(name)?;
        // SAFETY: el manejador es nuestro y no se pasan argumentos.
        match unsafe { StartServiceW(service.0, None) } {
            Err(error) if !is(&error, ERROR_SERVICE_ALREADY_RUNNING) => return Err(code(error)),
            _ => {}
        }
        service.wait_for(SERVICE_RUNNING)
    }

    /// Lo para, si existe y esta en marcha, y espera a que termine.
    ///
    /// # Errors
    ///
    /// Si no para a tiempo.
    pub fn stop(&self, name: &str) -> io::Result<()> {
        let Some(service) = self.service(name)? else {
            return Ok(());
        };
        let mut status = SERVICE_STATUS::default();
        // SAFETY: `status` vive durante la llamada.
        match unsafe { ControlService(service.0, SERVICE_CONTROL_STOP, &raw mut status) } {
            Err(error) if is(&error, ERROR_SERVICE_NOT_ACTIVE) => Ok(()),
            Err(error) => Err(code(error)),
            Ok(()) => service.wait_for(SERVICE_STOPPED),
        }
    }

    /// Lo para y lo quita. Si no existe, no hace nada.
    ///
    /// # Errors
    ///
    /// Si no para o Windows no lo quita.
    pub fn remove(&self, name: &str) -> io::Result<()> {
        self.stop(name)?;
        let Some(service) = self.service(name)? else {
            return Ok(());
        };
        // SAFETY: el manejador es nuestro.
        unsafe { DeleteService(service.0) }.map_err(code)
    }
}

impl Service {
    /// Lo que no cabe al crearlo: la descripcion, los privilegios y que hacer si se cae.
    fn describe(&self, spec: &Spec) -> io::Result<()> {
        let mut about = wide(spec.about);
        let mut privileges: Vec<u16> = Vec::new();
        for one in spec.privileges {
            privileges.extend(wide(one));
        }
        privileges.push(0);
        // Cada vez mas despacio, y olvida las caidas de hace mas de un dia.
        let mut restarts = [1_000, 5_000, 30_000].map(|delay| SC_ACTION {
            Type: SC_ACTION_RESTART,
            Delay: delay,
        });
        let description = SERVICE_DESCRIPTIONW {
            lpDescription: PWSTR(about.as_mut_ptr()),
        };
        let required = SERVICE_REQUIRED_PRIVILEGES_INFOW {
            pmszRequiredPrivileges: PWSTR(privileges.as_mut_ptr()),
        };
        let failure = SERVICE_FAILURE_ACTIONSW {
            dwResetPeriod: 24 * 60 * 60,
            cActions: restarts.len() as u32,
            lpsaActions: restarts.as_mut_ptr(),
            ..Default::default()
        };
        // Tambien si para diciendo que fallo, no solo si se cae.
        let also = SERVICE_FAILURE_ACTIONS_FLAG {
            fFailureActionsOnNonCrashFailures: true.into(),
        };
        for (what, data) in [
            (
                SERVICE_CONFIG_DESCRIPTION,
                (&raw const description).cast::<c_void>(),
            ),
            (
                SERVICE_CONFIG_REQUIRED_PRIVILEGES_INFO,
                (&raw const required).cast(),
            ),
            (SERVICE_CONFIG_FAILURE_ACTIONS, (&raw const failure).cast()),
            (
                SERVICE_CONFIG_FAILURE_ACTIONS_FLAG,
                (&raw const also).cast(),
            ),
        ] {
            // SAFETY: cada estructura es la que pide su clase, y todo lo que apunta sigue
            // vivo.
            unsafe { ChangeServiceConfig2W(self.0, what, Some(data)) }.map_err(code)?;
        }
        Ok(())
    }

    fn wait_for(&self, state: SERVICE_STATUS_CURRENT_STATE) -> io::Result<()> {
        let until = Instant::now() + PATIENCE;
        loop {
            let mut status = SERVICE_STATUS::default();
            // SAFETY: `status` vive durante la llamada.
            unsafe { QueryServiceStatus(self.0, &raw mut status) }.map_err(code)?;
            if status.dwCurrentState == state {
                return Ok(());
            }
            let gave_up = state == SERVICE_RUNNING && status.dwCurrentState == SERVICE_STOPPED;
            if gave_up || Instant::now() > until {
                let why = if gave_up {
                    "se paro nada mas arrancar"
                } else {
                    "tarda demasiado"
                };
                return Err(io::Error::other(why));
            }
            std::thread::sleep(Duration::from_millis(100));
        }
    }
}

/// Deja hecha la carpeta `path`, en la que solo entran el sistema, los administradores y
/// las cuentas de `also`, que pueden cambiar lo de dentro.
///
/// Si ya existe y no la hizo un administrador, no se usa: en `ProgramData` cualquiera
/// puede crearla antes, y quien la crea puede volver a abrirse la puerta.
///
/// # Errors
///
/// En ese caso, o si Windows no deja.
pub fn protected_folder(path: &Path, also: &[&str]) -> io::Result<()> {
    use std::fmt::Write as _;

    let mut list = "O:BAD:P(A;OICI;FA;;;SY)(A;OICI;FA;;;BA)".to_owned();
    for sid in also {
        let _ = write!(list, "(A;OICI;0x1301bf;;;{sid})");
    }
    let access = Descriptor::parse(&list)?;
    let attributes = SECURITY_ATTRIBUTES {
        nLength: size_of::<SECURITY_ATTRIBUTES>() as u32,
        lpSecurityDescriptor: access.0.0,
        bInheritHandle: false.into(),
    };
    let name = HSTRING::from(path);
    // SAFETY: el nombre y los permisos viven durante la llamada.
    match unsafe { CreateDirectoryW(&name, Some(&raw const attributes)) } {
        Ok(()) => return Ok(()),
        Err(error) if is(&error, ERROR_ALREADY_EXISTS) => {}
        Err(error) => return Err(code(error)),
    }
    let found = std::fs::symlink_metadata(path)?;
    let link = found.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT.0 != 0;
    if !found.is_dir() || link || !made_by_an_administrator(&name)? {
        let what = format!("{} ya existia y no es nuestra", path.display());
        return Err(io::Error::new(io::ErrorKind::PermissionDenied, what));
    }
    let (mut dacl, mut present, mut default) =
        (std::ptr::null_mut::<ACL>(), false.into(), false.into());
    // SAFETY: `dacl` apunta dentro de `access`, que sigue vivo.
    unsafe {
        GetSecurityDescriptorDacl(access.0, &raw mut present, &raw mut dacl, &raw mut default)
            .map_err(code)?;
        SetNamedSecurityInfoW(
            &name,
            SE_FILE_OBJECT,
            DACL_SECURITY_INFORMATION | PROTECTED_DACL_SECURITY_INFORMATION,
            None,
            None,
            Some(dacl),
            None,
        )
    }
    .ok()
    .map_err(code)
}

fn made_by_an_administrator(name: &HSTRING) -> io::Result<bool> {
    let (mut owner, mut descriptor) = (PSID::default(), PSECURITY_DESCRIPTOR::default());
    let mut text = PWSTR::null();
    // SAFETY: lo que dejan las dos llamadas se libera: el texto aqui, y el descriptor, al
    // que apunta `owner`, al soltar `_keep`.
    unsafe {
        GetNamedSecurityInfoW(
            name,
            SE_FILE_OBJECT,
            OWNER_SECURITY_INFORMATION,
            Some(&raw mut owner),
            None,
            None,
            None,
            &raw mut descriptor,
        )
        .ok()
        .map_err(code)?;
        let _keep = Descriptor(descriptor);
        ConvertSidToStringSidW(owner, &raw mut text).map_err(code)?;
        let sid = text.to_string();
        LocalFree(Some(HLOCAL(text.0.cast())));
        Ok(sid.is_ok_and(|sid| sid == "S-1-5-32-544" || sid == "S-1-5-18"))
    }
}

/// Permisos escritos por Windows, que hay que devolverle.
struct Descriptor(PSECURITY_DESCRIPTOR);

impl Descriptor {
    fn parse(list: &str) -> io::Result<Self> {
        let mut descriptor = PSECURITY_DESCRIPTOR::default();
        // SAFETY: el texto vive durante la llamada; lo que deja se libera en `drop`.
        unsafe {
            ConvertStringSecurityDescriptorToSecurityDescriptorW(
                &HSTRING::from(list),
                SDDL_REVISION_1,
                &raw mut descriptor,
                None,
            )
        }
        .map_err(code)?;
        Ok(Self(descriptor))
    }
}

impl Drop for Descriptor {
    fn drop(&mut self) {
        // SAFETY: lo reservo Windows con LocalAlloc y se libera una sola vez.
        unsafe { LocalFree(Some(HLOCAL(self.0.0))) };
    }
}

/// Deja en `at` un acceso directo a `program`.
///
/// # Errors
///
/// Si Windows no puede crearlo.
pub fn shortcut(at: &Path, program: &Path) -> io::Result<()> {
    // SAFETY: cada objeto es de este hilo y se suelta antes de salir de su bloque, y los
    // textos viven durante las llamadas.
    unsafe {
        let started = CoInitializeEx(None, COINIT_APARTMENTTHREADED);
        started.ok().map_err(code)?;
        let done = (|| {
            let link: IShellLinkW = CoCreateInstance(&ShellLink, None, CLSCTX_INPROC_SERVER)?;
            link.SetPath(&HSTRING::from(program))?;
            link.cast::<IPersistFile>()?.Save(&HSTRING::from(at), true)
        })();
        CoUninitialize();
        done.map_err(code)
    }
}

/// Si Windows pregunta antes de dejar que un programa haga de administrador. Si no, la
/// puerta de los administradores esta abierta para cualquier programa de la persona.
#[must_use]
pub fn asks_before_elevating() -> bool {
    let read = |name: PCWSTR| {
        let (mut value, mut size) = (0_u32, size_of::<u32>() as u32);
        // SAFETY: `value` y `size` viven durante la llamada, y el tamano es el suyo.
        let result = unsafe {
            RegGetValueW(
                HKEY_LOCAL_MACHINE,
                w!(r"SOFTWARE\Microsoft\Windows\CurrentVersion\Policies\System"),
                name,
                RRF_RT_REG_DWORD,
                None,
                Some((&raw mut value).cast::<c_void>()),
                Some(&raw mut size),
            )
        };
        result.is_ok().then_some(value)
    };
    // Si no se puede leer, Windows usa lo de fabrica, que es preguntar.
    read(w!("EnableLUA")) != Some(0) && read(w!("ConsentPromptBehaviorAdmin")) != Some(0)
}

fn wide(text: &str) -> Vec<u16> {
    std::ffi::OsStr::new(text)
        .encode_wide()
        .chain([0])
        .collect()
}

fn is(error: &windows::core::Error, what: WIN32_ERROR) -> bool {
    WIN32_ERROR::from_error(error) == Some(what)
}

/// `windows` guarda un HRESULT; con el codigo de Win32 que lleva dentro, `io::Error` sabe
/// que paso.
#[allow(clippy::needless_pass_by_value)] // Se usa en `map_err`, que la da entera.
fn code(error: windows::core::Error) -> io::Error {
    WIN32_ERROR::from_error(&error).map_or_else(
        || io::Error::other(error.clone()),
        |code| io::Error::from_raw_os_error(code.0.cast_signed()),
    )
}
