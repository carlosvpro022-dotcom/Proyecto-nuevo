//! La tuberia con nombre: quien la abre y quien hay al otro lado.

// La API de Windows es insegura para Rust. Cada bloque lleva su motivo.
#![allow(unsafe_code)]

use std::ffi::c_void;
use std::fmt::Write as _;
use std::io;
use std::os::windows::io::AsRawHandle;
use std::time::Duration;

use tokio::net::windows::named_pipe::{NamedPipeClient, NamedPipeServer, ServerOptions};
use windows::Win32::Foundation::{
    CloseHandle, ERROR_FILE_NOT_FOUND, ERROR_PIPE_BUSY, HANDLE, HLOCAL, LocalFree, WIN32_ERROR,
};
use windows::Win32::Security::Authorization::{
    ConvertSidToStringSidW, ConvertStringSecurityDescriptorToSecurityDescriptorW, SDDL_REVISION_1,
};
use windows::Win32::Security::{
    GetTokenInformation, LookupAccountNameW, PSECURITY_DESCRIPTOR, PSID, SECURITY_ATTRIBUTES,
    SID_NAME_USE, TOKEN_QUERY, TOKEN_USER, TokenUser,
};
use windows::Win32::Storage::FileSystem::{
    CreateFileW, FILE_FLAG_OVERLAPPED, FILE_GENERIC_READ, FILE_SHARE_NONE, FILE_WRITE_DATA,
    OPEN_EXISTING, SECURITY_IDENTIFICATION, SECURITY_SQOS_PRESENT,
};
use windows::Win32::System::Pipes::{GetNamedPipeClientProcessId, GetNamedPipeServerProcessId};
use windows::Win32::System::Services::{
    CloseServiceHandle, OpenSCManagerW, OpenServiceW, QueryServiceStatusEx, SC_HANDLE,
    SC_MANAGER_CONNECT, SC_STATUS_PROCESS_INFO, SERVICE_QUERY_STATUS, SERVICE_STATUS_PROCESS,
};
use windows::Win32::System::Threading::{GetCurrentProcess, OpenProcessToken};
use windows::core::{HSTRING, PWSTR};

use crate::error::{ChannelError, ChannelResult};

/// Cada cuanto se vuelve a mirar si el otro extremo ya esta.
const RETRY: Duration = Duration::from_millis(50);

/// Cada cuanto se vuelve a probar un nombre ocupado.
const BUSY_RETRY: Duration = Duration::from_millis(200);
/// Bytes de sobra para cualquier SID con su cabecera.
const SID_ROOM: usize = 256;

/// Lo que puede hacer quien entra: leer y escribir.
///
/// No `GENERIC_WRITE`, que lleva dentro el permiso de crear otra tuberia con el mismo
/// nombre, o sea, de ponerse en lugar de quien sirve.
const VISITOR: u32 = FILE_GENERIC_READ.0 | FILE_WRITE_DATA.0;

/// Una cuenta de Windows, por su identificador y no por su nombre, que puede cambiar.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Sid(String);

impl Sid {
    /// El propio sistema (`LocalSystem`).
    pub fn system() -> Self {
        Self("S-1-5-18".to_owned())
    }

    /// Los administradores. Windows solo lo da por bueno en un programa abierto **como
    /// administrador**: no basta con que la persona lo sea.
    pub fn administrators() -> Self {
        Self("S-1-5-32-544".to_owned())
    }

    /// La persona a la que sirve este servicio: la de `--cuenta S-1-5-21-...`, que esta en
    /// la orden con la que Windows lo arranca y solo cambia un administrador.
    ///
    /// # Errors
    ///
    /// Si falta, no tiene esa forma o hay algo mas.
    pub fn of_the_owner() -> ChannelResult<Self> {
        let mut args = std::env::args().skip(1);
        match (args.next().as_deref(), args.next(), args.next()) {
            (Some("--cuenta"), Some(sid), None) => Self::parse(&sid),
            _ => Err(ChannelError::Name),
        }
    }

    /// Una cuenta ya escrita como `S-1-...`.
    ///
    /// # Errors
    ///
    /// Si no tiene esa forma. Se exige porque acaba dentro de una lista de acceso.
    pub fn parse(text: &str) -> ChannelResult<Self> {
        let ok = text.strip_prefix("S-1-").is_some_and(|rest| {
            rest.split('-')
                .all(|part| !part.is_empty() && part.bytes().all(|b| b.is_ascii_digit()))
        });
        if ok {
            Ok(Self(text.to_owned()))
        } else {
            Err(ChannelError::Name)
        }
    }

    /// La cuenta virtual de un servicio (`NT SERVICE\nombre`).
    ///
    /// # Errors
    ///
    /// Si el nombre no es valido o Windows no conoce el servicio.
    pub fn of_service(name: &str) -> ChannelResult<Self> {
        check_name(name)?;
        let account = HSTRING::from(format!("NT SERVICE\\{name}"));
        let mut sid = [0_u64; SID_ROOM / 8];
        let mut sid_len = SID_ROOM as u32;
        let mut domain = [0_u16; 256];
        let mut domain_len = domain.len() as u32;
        let mut kind = SID_NAME_USE::default();
        let psid = PSID(sid.as_mut_ptr().cast());
        // SAFETY: los dos buferes viven durante la llamada y se pasa su tamano real.
        unsafe {
            LookupAccountNameW(
                None,
                &account,
                Some(psid),
                &raw mut sid_len,
                Some(PWSTR(domain.as_mut_ptr())),
                &raw mut domain_len,
                &raw mut kind,
            )
        }
        .map_err(io::Error::from)?;
        sid_text(psid)
    }

    /// La cuenta con la que corre este proceso.
    ///
    /// # Errors
    ///
    /// Si Windows no deja consultarla.
    pub fn of_this_process() -> ChannelResult<Self> {
        let mut token = HANDLE::default();
        // SAFETY: `GetCurrentProcess` no se cierra; el testigo se cierra abajo.
        unsafe { OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, &raw mut token) }
            .map_err(io::Error::from)?;
        let sid = Self::of_token(token);
        // SAFETY: el testigo es nuestro y ya no se usa.
        let _ = unsafe { CloseHandle(token) };
        sid
    }

    /// La cuenta de la que es un testigo, abierto al menos para consultarlo.
    ///
    /// # Errors
    ///
    /// Si Windows no deja consultarla.
    pub fn of_token(token: HANDLE) -> ChannelResult<Self> {
        let mut room = [0_u64; (SID_ROOM + size_of::<TOKEN_USER>()) / 8];
        let mut written = 0;
        // SAFETY: el bufer esta alineado para TOKEN_USER y se pasa su tamano real.
        unsafe {
            GetTokenInformation(
                token,
                TokenUser,
                Some(room.as_mut_ptr().cast()),
                size_of_val(&room) as u32,
                &raw mut written,
            )
        }
        .map_err(io::Error::from)?;
        // SAFETY: la llamada anterior dejo ahi un TOKEN_USER valido, cuyo SID apunta
        // dentro del mismo bufer, que sigue vivo.
        let user = unsafe { &*room.as_ptr().cast::<TOKEN_USER>() };
        sid_text(user.User.Sid)
    }

    /// El identificador, como `S-1-...`.
    pub fn as_str(&self) -> &str {
        &self.0
    }
}

/// Quien tiene que estar al otro lado.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Expected {
    /// Justo este proceso: el que se acaba de lanzar, mientras quien lo lanzo lo
    /// tenga abierto y su numero no pueda pasar a otro.
    Process(u32),
    /// El proceso que Windows tiene registrado ahora mismo para este servicio.
    Service(String),
}

impl Expected {
    /// Comprueba que `pid` es quien debe.
    fn check(&self, pid: u32) -> ChannelResult<()> {
        let right = match self {
            Self::Process(expected) => Some(*expected),
            Self::Service(name) => service_process(name)?,
        };
        if right == Some(pid) {
            Ok(())
        } else {
            Err(ChannelError::Stranger { pid })
        }
    }
}

/// El extremo que espera.
///
/// La tuberia del siguiente se crea antes de entregar la de quien llego: su nombre nunca
/// queda libre, asi que nadie puede ocuparlo entre visitas.
/// No se reutiliza la misma porque `mio` 1.2.4 conserva el cierre de la visita anterior.
#[derive(Debug)]
pub struct Listener {
    pipe: NamedPipeServer,
    name: String,
    access: SecurityDescriptor,
}

impl Listener {
    /// Crea el canal `name` para las cuentas de `allowed` y la propia, y nadie mas.
    ///
    /// # Errors
    ///
    /// Si el nombre no es valido o **ya esta ocupado**: entonces hay otro programa en
    /// su lugar, y no se debe seguir.
    pub fn open(name: &str, allowed: &[Sid]) -> ChannelResult<Self> {
        check_name(name)?;
        let access = SecurityDescriptor::for_accounts(&Sid::of_this_process()?, allowed)?;
        Ok(Self {
            pipe: create(name, &access, true)?,
            name: name.to_owned(),
            access,
        })
    }

    /// Como [`Self::open`], pero si no se puede, lo dice una vez e insiste.
    ///
    /// Al reiniciarse un servicio su tuberia esta ocupada un momento: el otro extremo aun
    /// no ha soltado la de antes. Si la tuviera otro programa no le serviria de nada,
    /// porque quien entra comprueba quien atiende.
    pub async fn open_when_free(name: &str, allowed: &[Sid]) -> Self {
        let mut told = false;
        loop {
            match Self::open(name, allowed) {
                Ok(listener) => return listener,
                Err(error) => {
                    if !told {
                        tracing::warn!(canal = name, %error, "no se puede abrir; se insiste");
                    }
                    told = true;
                    tokio::time::sleep(BUSY_RETRY).await;
                }
            }
        }
    }

    /// Espera a cualquiera de las cuentas admitidas al abrirlo. Windows ya no deja entrar
    /// a las demas.
    ///
    /// # Errors
    ///
    /// Como [`Self::accept`].
    pub async fn accept_allowed(&mut self) -> ChannelResult<NamedPipeServer> {
        self.next_visit(None).await
    }

    /// Espera a que llegue quien debe, y despide a cualquier otro.
    ///
    /// Lo que devuelve es de quien llama y dura lo que quiera. La tuberia del siguiente
    /// ya existe entonces: el nombre nunca queda libre.
    ///
    /// # Errors
    ///
    /// Si no se puede preparar la del siguiente. Un extrano, o alguien que entra y se
    /// va, no es un error: se anota y se sigue.
    pub async fn accept(&mut self, expected: &Expected) -> ChannelResult<NamedPipeServer> {
        self.next_visit(Some(expected)).await
    }

    async fn next_visit(&mut self, expected: Option<&Expected>) -> ChannelResult<NamedPipeServer> {
        loop {
            let arrived = self.pipe.connect().await;
            let next = create(&self.name, &self.access, false)?;
            let pipe = std::mem::replace(&mut self.pipe, next);
            let checked = arrived
                .map_err(ChannelError::from)
                .and_then(|()| visitor(&pipe))
                .and_then(|pid| expected.map_or(Ok(()), |expected| expected.check(pid)));
            match checked {
                Ok(()) => return Ok(pipe),
                Err(error) => {
                    tracing::warn!(canal = %self.name, %error, "visita rechazada");
                }
            }
        }
    }
}

/// El proceso que abrio el otro extremo.
fn visitor(pipe: &NamedPipeServer) -> ChannelResult<u32> {
    let mut pid = 0;
    // SAFETY: la tuberia es nuestra y sigue abierta.
    unsafe { GetNamedPipeClientProcessId(HANDLE(pipe.as_raw_handle()), &raw mut pid) }
        .map_err(io::Error::from)?;
    Ok(pid)
}

/// Una tuberia nueva con ese nombre. `first` exige que no hubiera ninguna.
fn create(name: &str, access: &SecurityDescriptor, first: bool) -> io::Result<NamedPipeServer> {
    let mut attributes = SECURITY_ATTRIBUTES {
        nLength: size_of::<SECURITY_ATTRIBUTES>() as u32,
        lpSecurityDescriptor: access.0.0,
        bInheritHandle: false.into(),
    };
    // SAFETY: `attributes` y el descriptor al que apunta siguen vivos hasta que vuelve la
    // llamada, que se queda con una copia.
    unsafe {
        ServerOptions::new()
            .first_pipe_instance(first)
            .reject_remote_clients(true)
            .create_with_security_attributes_raw(path(name), (&raw mut attributes).cast::<c_void>())
    }
}

/// Entra en el canal `name`, esperando hasta `patience` a que exista y este libre.
///
/// Comprueba a quien espera al otro lado **antes** de enviar nada. El otro extremo
/// puede saber quienes somos, pero no actuar en nuestro nombre.
///
/// # Errors
///
/// Si no aparece a tiempo, no se permite entrar o al otro lado no esta quien debe.
pub async fn connect(
    name: &str,
    expected: &Expected,
    patience: Duration,
) -> ChannelResult<NamedPipeClient> {
    check_name(name)?;
    let until = tokio::time::Instant::now() + patience;
    let pipe = loop {
        match enter(name) {
            Ok(pipe) => break pipe,
            Err(error) if not_yet(&error) && tokio::time::Instant::now() < until => {
                tokio::time::sleep(RETRY).await;
            }
            Err(error) => return Err(error.into()),
        }
    };
    let mut pid = 0;
    // SAFETY: la tuberia es nuestra y sigue abierta.
    unsafe { GetNamedPipeServerProcessId(HANDLE(pipe.as_raw_handle()), &raw mut pid) }
        .map_err(io::Error::from)?;
    expected.check(pid)?;
    Ok(pipe)
}

/// Abre la tuberia con los permisos justos de [`VISITOR`], que `tokio` no sabe pedir.
fn enter(name: &str) -> io::Result<NamedPipeClient> {
    // SAFETY: el nombre vive durante la llamada. El manejador es nuevo, es de una
    // tuberia abierta para uso asincrono y pasa a ser del cliente, que lo cierra.
    unsafe {
        let handle = CreateFileW(
            &HSTRING::from(path(name)),
            VISITOR,
            FILE_SHARE_NONE,
            None,
            OPEN_EXISTING,
            // Quien sirve puede saber que cuenta somos, no actuar en nuestro nombre.
            FILE_FLAG_OVERLAPPED | SECURITY_SQOS_PRESENT | SECURITY_IDENTIFICATION,
            None,
        )
        .map_err(from_windows)?;
        NamedPipeClient::from_raw_handle(handle.0)
    }
}

/// `windows` guarda un HRESULT; aqui se compara el codigo de Win32 que lleva dentro.
fn from_windows(error: windows::core::Error) -> io::Error {
    WIN32_ERROR::from_error(&error).map_or_else(
        || error.into(),
        |code| io::Error::from_raw_os_error(code.0.cast_signed()),
    )
}

fn not_yet(error: &io::Error) -> bool {
    [ERROR_FILE_NOT_FOUND, ERROR_PIPE_BUSY]
        .iter()
        .any(|code| error.raw_os_error() == Some(code.0.cast_signed()))
}

fn path(name: &str) -> String {
    format!(r"\\.\pipe\{name}")
}

/// Solo letras, cifras, punto y guion: nada que cambie de sitio la ruta.
fn check_name(name: &str) -> ChannelResult<()> {
    let ok = (1..=100).contains(&name.len())
        && name
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'.' || b == b'-');
    if ok { Ok(()) } else { Err(ChannelError::Name) }
}

/// El proceso del servicio `name`, si esta en marcha.
fn service_process(name: &str) -> ChannelResult<Option<u32>> {
    check_name(name)?;
    let mut status = SERVICE_STATUS_PROCESS::default();
    let mut needed = 0;
    // SAFETY: cada manejador se cierra al soltar su `ServiceHandle`, y el trozo de
    // memoria es exactamente `status`, que admite cualquier valor de sus bytes.
    unsafe {
        let manager =
            ServiceHandle(OpenSCManagerW(None, None, SC_MANAGER_CONNECT).map_err(io::Error::from)?);
        let service = ServiceHandle(
            OpenServiceW(manager.0, &HSTRING::from(name), SERVICE_QUERY_STATUS)
                .map_err(io::Error::from)?,
        );
        let bytes = std::slice::from_raw_parts_mut(
            (&raw mut status).cast::<u8>(),
            size_of::<SERVICE_STATUS_PROCESS>(),
        );
        QueryServiceStatusEx(
            service.0,
            SC_STATUS_PROCESS_INFO,
            Some(bytes),
            &raw mut needed,
        )
        .map_err(io::Error::from)?;
    }
    Ok((status.dwProcessId != 0).then_some(status.dwProcessId))
}

struct ServiceHandle(SC_HANDLE);

impl Drop for ServiceHandle {
    fn drop(&mut self) {
        // SAFETY: el manejador es nuestro y se cierra una sola vez.
        let _ = unsafe { CloseServiceHandle(self.0) };
    }
}

/// Lista de acceso hecha por Windows, que hay que devolverle.
#[derive(Debug)]
struct SecurityDescriptor(PSECURITY_DESCRIPTOR);

// SAFETY: apunta a memoria de LocalAlloc que nadie cambia despues de crearla, y que se
// puede leer y liberar desde cualquier hilo.
unsafe impl Send for SecurityDescriptor {}
// SAFETY: lo mismo; solo se lee.
unsafe impl Sync for SecurityDescriptor {}

impl SecurityDescriptor {
    /// Todo para `owner`, que sirve; leer y escribir para `allowed`. Lo demas queda
    /// fuera, y la red antes que nadie.
    fn for_accounts(owner: &Sid, allowed: &[Sid]) -> ChannelResult<Self> {
        let mut list = format!("D:P(D;;GA;;;NU)(A;;GA;;;{})", owner.as_str());
        for sid in allowed {
            let _ = write!(list, "(A;;{VISITOR:#x};;;{})", sid.as_str());
        }
        let mut descriptor = PSECURITY_DESCRIPTOR::default();
        // SAFETY: el texto vive durante la llamada, y lo que deja en `descriptor` se
        // libera en `drop`.
        unsafe {
            ConvertStringSecurityDescriptorToSecurityDescriptorW(
                &HSTRING::from(list),
                SDDL_REVISION_1,
                &raw mut descriptor,
                None,
            )
        }
        .map_err(io::Error::from)?;
        Ok(Self(descriptor))
    }
}

impl Drop for SecurityDescriptor {
    fn drop(&mut self) {
        // SAFETY: lo reservo Windows con LocalAlloc y se libera una sola vez.
        unsafe { LocalFree(Some(HLOCAL(self.0.0))) };
    }
}

fn sid_text(sid: PSID) -> ChannelResult<Sid> {
    let mut text = PWSTR::null();
    // SAFETY: `sid` apunta a un SID valido del que llama. El texto lo reserva Windows,
    // se copia y se le devuelve.
    let copy = unsafe {
        ConvertSidToStringSidW(sid, &raw mut text).map_err(io::Error::from)?;
        let copy = text.to_string();
        LocalFree(Some(HLOCAL(text.0.cast())));
        copy
    };
    Sid::parse(&copy.map_err(|_| ChannelError::Name)?)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_service_has_the_account_windows_documents_for_it() {
        // El SID de TrustedInstaller es publico y el mismo en todos los equipos.
        assert_eq!(
            Sid::of_service("TrustedInstaller").unwrap().as_str(),
            "S-1-5-80-956008885-3418522649-1831038044-1853292631-2271478464"
        );
    }

    #[test]
    fn an_account_that_would_change_the_access_list_is_refused() {
        for bad in [
            "",
            "WD",
            "S-1-",
            "S-1-5-",
            "S-1-5-18)(A;;GA;;;WD",
            "s-1-5-18",
        ] {
            assert!(Sid::parse(bad).is_err(), "{bad}");
        }
        assert_eq!(Sid::parse("S-1-5-18").unwrap(), Sid::system());
    }

    #[test]
    fn a_name_cannot_leave_its_place() {
        for bad in ["", r"a\b", "a/b", "a b", "ñ", &"x".repeat(101)] {
            assert!(check_name(bad).is_err(), "{bad}");
        }
        assert!(check_name("NexusRemote.Core-1").is_ok());
    }

    #[test]
    fn this_process_is_not_a_service_of_windows() {
        let here = std::process::id();
        let schedule = service_process("Schedule").unwrap();
        assert!(schedule.is_some_and(|pid| pid != 0 && pid != here));
        assert!(
            Expected::Service("Schedule".to_owned())
                .check(here)
                .is_err()
        );
        assert!(
            Expected::Service("NexusNoExiste".to_owned())
                .check(here)
                .is_err()
        );
        assert!(Expected::Process(here).check(here).is_ok());
    }
}
