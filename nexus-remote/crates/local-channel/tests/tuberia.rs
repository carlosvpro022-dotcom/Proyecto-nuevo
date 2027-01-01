//! El canal de verdad, entre procesos de verdad. Solo en Windows.
#![cfg(windows)]

use std::io::ErrorKind;
use std::process::{Child, Command};
use std::time::Duration;

use nexus_local_channel::{Channel, ChannelError, Expected, Listener, Sid, connect};
use serde::{Deserialize, Serialize};
use tokio::io::AsyncReadExt;
use tokio::net::windows::named_pipe::{ClientOptions, ServerOptions};
use windows::Win32::Foundation::HANDLE;
use windows::Win32::Security::Authorization::ConvertStringSidToSidW;
use windows::Win32::Security::{
    CREATE_RESTRICTED_TOKEN_FLAGS, CreateRestrictedToken, ImpersonateLoggedOnUser, PSID,
    RevertToSelf, SID_AND_ATTRIBUTES, TOKEN_ALL_ACCESS,
};
use windows::Win32::System::Threading::{GetCurrentProcess, OpenProcessToken};
use windows::core::HSTRING;

#[derive(Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case", deny_unknown_fields)]
enum Word {
    Hello { from: u32 },
    Welcome,
}

const LIMIT: u32 = 1024;
const PATIENCE: Duration = Duration::from_secs(10);
/// Con esto, [`the_child`] hace de otro proceso.
const CHILD: &str = "NEXUS_CANAL_HIJO";

fn name(test: &str) -> String {
    format!("NexusRemote.prueba.{test}.{}", std::process::id())
}

fn me() -> Expected {
    Expected::Process(std::process::id())
}

fn mine() -> [Sid; 1] {
    [Sid::of_this_process().unwrap()]
}

fn denied(error: &ChannelError) -> bool {
    matches!(error, ChannelError::Io(e) if e.kind() == ErrorKind::PermissionDenied)
}

fn child(name: &str) -> Child {
    Command::new(std::env::current_exe().unwrap())
        .args(["--exact", "the_child", "--ignored"])
        .env(CHILD, format!("{name} {}", std::process::id()))
        .spawn()
        .unwrap()
}

/// No es una prueba: es el otro proceso de las demas.
#[tokio::test]
#[ignore = "lo lanzan las otras pruebas"]
async fn the_child() {
    let Ok(what) = std::env::var(CHILD) else {
        return;
    };
    let (name, parent) = what.split_once(' ').unwrap();
    let server = Expected::Process(parent.parse().unwrap());
    let pipe = connect(name, &server, PATIENCE).await.unwrap();
    let mut channel = Channel::<_, Word, Word>::new(pipe, LIMIT);
    let from = std::process::id();
    channel.send(&Word::Hello { from }).await.unwrap();
    assert_eq!(channel.recv().await.unwrap(), Some(Word::Welcome));
}

#[tokio::test]
async fn two_processes_talk_and_the_next_visit_finds_the_same_channel() {
    let name = name("hablar");
    let mut listener = Listener::open(&name, &mine()).unwrap();
    for _ in 0..3 {
        let mut child = child(&name);
        let pipe = listener.accept(&Expected::Process(child.id())).await;
        let mut channel = Channel::<_, Word, Word>::new(pipe.unwrap(), LIMIT);
        let hello = channel.recv().await.unwrap();
        assert_eq!(hello, Some(Word::Hello { from: child.id() }));
        channel.send(&Word::Welcome).await.unwrap();
        assert_eq!(channel.recv().await.unwrap(), None, "el hijo cierra");
        assert!(child.wait().unwrap().success());
    }
}

#[tokio::test]
async fn a_stranger_with_the_right_account_is_thrown_out_and_the_right_one_enters() {
    let name = name("extrano");
    let mut listener = Listener::open(&name, &mine()).unwrap();
    // La misma cuenta y el servidor correcto, pero no es el proceso que se espera.
    let mut stranger = connect(&name, &me(), PATIENCE).await.unwrap();
    let insisting = tokio::spawn({
        let name = name.clone();
        async move {
            for _ in 0..30 {
                let _ = connect(&name, &me(), Duration::from_millis(200)).await;
            }
        }
    });
    let mut child = child(&name);
    let expected = Expected::Process(child.id());
    let pipe = listener.accept(&expected).await.unwrap();
    let mut channel = Channel::<_, Word, Word>::new(pipe, LIMIT);
    assert_eq!(
        channel.recv().await.unwrap(),
        Some(Word::Hello { from: child.id() })
    );
    channel.send(&Word::Welcome).await.unwrap();
    assert!(child.wait().unwrap().success());
    insisting.abort();
    let read = stranger.read(&mut [0; 8]).await;
    assert!(matches!(read, Ok(0) | Err(_)), "no debe recibir nada");
}

#[tokio::test]
async fn the_client_leaves_if_someone_else_is_serving() {
    for (n, expected) in [
        Expected::Process(4),
        Expected::Service("Schedule".to_owned()),
    ]
    .into_iter()
    .enumerate()
    {
        let name = name(&format!("suplantado{n}"));
        let _listener = Listener::open(&name, &mine()).unwrap();
        let result = connect(&name, &expected, PATIENCE).await;
        assert!(
            matches!(result, Err(ChannelError::Stranger { pid }) if pid == std::process::id()),
            "{expected:?}"
        );
    }
}

/// Mientras viva, este hilo no cuenta como la cuenta que sirve, pero sigue siendo uno
/// de los «usuarios autenticados».
struct SomeoneElse;

impl SomeoneElse {
    const SID: &str = "S-1-5-11";

    fn enter() -> Self {
        Self::without(&mine())
    }

    /// Como este proceso, pero con esas cuentas o grupos solo para prohibir. Es lo que le
    /// hace Windows a un administrador que no abre el programa como tal.
    fn without(what: &[Sid]) -> Self {
        let (mut token, mut without) = (HANDLE::default(), HANDLE::default());
        let mut off = Vec::new();
        // SAFETY: todo apunta a variables de esta funcion. Cambia solo este hilo, y lo
        // poco que no se libera dura lo que dura la prueba.
        unsafe {
            OpenProcessToken(GetCurrentProcess(), TOKEN_ALL_ACCESS, &raw mut token).unwrap();
            for one in what {
                let mut sid = PSID::default();
                ConvertStringSidToSidW(&HSTRING::from(one.as_str()), &raw mut sid).unwrap();
                off.push(SID_AND_ATTRIBUTES {
                    Sid: sid,
                    Attributes: 0,
                });
            }
            let flags = CREATE_RESTRICTED_TOKEN_FLAGS(0);
            CreateRestrictedToken(token, flags, Some(&off), None, None, &raw mut without).unwrap();
            ImpersonateLoggedOnUser(without).unwrap();
        }
        Self
    }
}

impl Drop for SomeoneElse {
    fn drop(&mut self) {
        // SAFETY: devuelve a este hilo su propia cuenta.
        unsafe { RevertToSelf() }.unwrap();
    }
}

#[tokio::test]
async fn another_account_enters_only_if_listed_and_can_never_serve() {
    let (listed, unlisted) = (name("admitida"), name("no-admitida"));
    let allowed = [Sid::parse(SomeoneElse::SID).unwrap()];
    let _a = Listener::open(&listed, &allowed).unwrap();
    let _b = Listener::open(&unlisted, &[Sid::system()]).unwrap();

    // Sin paciencia no se suspende, asi que todo pasa en este mismo hilo.
    let other = SomeoneElse::enter();
    let serves = ServerOptions::new().create(format!(r"\\.\pipe\{listed}"));
    let enters = connect(&listed, &me(), Duration::ZERO).await;
    let stays_out = connect(&unlisted, &me(), Duration::ZERO).await;
    drop(other);

    assert!(enters.is_ok(), "{enters:?}");
    assert!(denied(&stays_out.unwrap_err()));
    assert_eq!(serves.unwrap_err().kind(), ErrorKind::PermissionDenied);
}

#[tokio::test]
async fn an_administrator_enters_only_when_running_as_such() {
    let name = name("administrar");
    let _listener = Listener::open(&name, &[Sid::administrators()]).unwrap();

    // Sin la propia cuenta, que al servir esta siempre admitida: el servicio y la ventana
    // tienen cuentas distintas, y aqui son el mismo proceso.
    let as_admin = {
        let _other = SomeoneElse::enter();
        connect(&name, &me(), Duration::ZERO).await
    };
    let as_usual = {
        let [this] = mine();
        let _other = SomeoneElse::without(&[this, Sid::administrators()]);
        connect(&name, &me(), Duration::ZERO).await
    };
    assert!(as_admin.is_ok(), "{as_admin:?}");
    assert!(denied(&as_usual.unwrap_err()));
}

#[tokio::test]
async fn nobody_can_take_the_name_nor_be_taken_for_us() {
    let name = name("nombre");
    let path = format!(r"\\.\pipe\{name}");
    let listener = Listener::open(&name, &mine()).unwrap();
    assert!(Listener::open(&name, &mine()).is_err(), "ya existe");
    drop(listener);

    // Alguien se adelanto y la creo antes: se nota y no se sigue.
    let _squatter = ServerOptions::new().create(&path).unwrap();
    let error = Listener::open(&name, &mine()).unwrap_err();
    assert!(denied(&error), "{error}");
}

#[tokio::test]
async fn it_cannot_be_opened_through_the_network() {
    let name = name("red");
    let remote = |name: &str| ClientOptions::new().open(format!(r"\\localhost\pipe\{name}"));

    // Una tuberia normal si se abre asi: la prueba puede fallar de verdad.
    let open = format!("{name}.abierta");
    let _plain = ServerOptions::new()
        .reject_remote_clients(false)
        .create(format!(r"\\.\pipe\{open}"))
        .unwrap();
    remote(&open).expect("esta maquina no deja ni la tuberia normal");

    let _listener = Listener::open(&name, &mine()).unwrap();
    assert!(remote(&name).is_err());
}

#[tokio::test]
async fn it_does_not_wait_for_ever() {
    let start = std::time::Instant::now();
    let result = connect(&name("nadie"), &me(), Duration::from_millis(200)).await;
    assert!(matches!(result, Err(ChannelError::Io(_))));
    assert!(start.elapsed() < Duration::from_secs(5));
}
