//! El agente en otro proceso, por tuberias de verdad. Solo en Windows.
#![cfg(windows)]

use std::process::{Child, Command};
use std::sync::Arc;
use std::time::{Duration, Instant};

use nexus_agent::windows::{Door, enter};
use nexus_agent::{RemoteDesktop, serve};
use nexus_capture::{ScreenCapturer, SyntheticCapturer, error::CaptureError};
use nexus_core::QualityProfile;
use nexus_core::monitor::{MonitorInfo, MonitorLayout};
use nexus_file_transfer::{AccessPolicy, Frame, SharedRoot};
use nexus_host_core::desktop::{Desktop, LocalDesktop};
use nexus_host_core::runtime::RecordingInjectors;
use nexus_host_core::screen::{CapturerSource, ScreenOutput};
use nexus_input::ResolvedInput;
use nexus_local_channel::{Expected, Sid};

/// Con esto, [`the_agent`] hace de agente.
const CHILD: &str = "NEXUS_AGENTE_HIJO";

struct Screen;

impl CapturerSource for Screen {
    fn create(&self) -> Result<Box<dyn ScreenCapturer>, CaptureError> {
        Ok(Box::new(SyntheticCapturer::new(
            self.monitors().unwrap_or_default(),
        )))
    }

    fn monitors(&self) -> Option<MonitorLayout> {
        Some(MonitorLayout(vec![MonitorInfo {
            index: 0,
            name: "Principal".to_owned(),
            width: 1920,
            height: 1080,
            origin_x: 0,
            origin_y: 0,
            scale_percent: 100,
            refresh_hz: Some(60),
            is_primary: true,
        }]))
    }
}

/// No es una prueba: es el otro proceso de la de abajo.
#[tokio::test(flavor = "multi_thread")]
#[ignore = "lo lanza la otra prueba"]
async fn the_agent() {
    let Ok(what) = std::env::var(CHILD) else {
        return;
    };
    let (name, parent) = what.split_once(' ').unwrap();
    let core = Expected::Process(parent.parse().unwrap());
    let lanes = enter(name, &core, Duration::from_secs(10)).await.unwrap();
    let desktop = LocalDesktop {
        injectors: Arc::new(RecordingInjectors::default()),
        capturers: Arc::new(Screen),
        ..Default::default()
    };
    serve(Arc::new(desktop), lanes).await;
}

fn agent(name: &str) -> Child {
    Command::new(std::env::current_exe().unwrap())
        .args(["--exact", "the_agent", "--ignored"])
        .env(CHILD, format!("{name} {}", std::process::id()))
        .spawn()
        .unwrap()
}

fn wait_until(what: &str, done: impl Fn() -> bool) {
    let limit = Instant::now() + Duration::from_secs(20);
    while !done() {
        assert!(Instant::now() < limit, "no ocurre: {what}");
        std::thread::sleep(Duration::from_millis(5));
    }
}

/// Mueve el raton mil veces, y dice cuanto tarda cada una.
fn hands(core: &RemoteDesktop) {
    let mut injector = core.injector();
    let mut took: Vec<_> = (0..1_000)
        .map(|x| {
            let start = Instant::now();
            injector
                .inject(&ResolvedInput::MoveCursor { x, y: x })
                .unwrap();
            start.elapsed()
        })
        .collect();
    injector.release_all().unwrap();
    took.sort();
    println!("raton: mitad {:?}, peor de 100 {:?}", took[500], took[990]);
    assert!(took[500] < Duration::from_millis(5), "{:?}", took[500]);
}

fn screen(core: &Arc<RemoteDesktop>) {
    let (orders, inbox) = std::sync::mpsc::channel();
    let (outbox, mut frames) = tokio::sync::mpsc::channel(2);
    let served = Arc::clone(core);
    let profile = QualityProfile::default();
    let thread = std::thread::spawn(move || served.serve_screen(0, &profile, &inbox, &outbox));
    let mut late = Vec::new();
    while late.len() < 30 {
        match frames.blocking_recv().unwrap() {
            ScreenOutput::Frame { captured_at, .. } => late.push(captured_at.elapsed()),
            ScreenOutput::Refused { .. } => {}
            ScreenOutput::Broken { detail } => panic!("{detail}"),
        }
    }
    late.sort();
    println!("pantalla: de capturar a recibir, mitad {:?}", late[15]);
    drop((orders, frames));
    thread.join().unwrap();
}

fn files(core: &RemoteDesktop) {
    let folder = tempfile::tempdir().unwrap();
    let whole: Vec<u8> = (0..5_000_000_u32).flat_map(u32::to_le_bytes).collect();
    let path = folder.path().join("grande.bin");
    std::fs::write(&path, &whole).unwrap();
    let mut files = core.files();
    files.set_policy(AccessPolicy::new(vec![SharedRoot::read_only(
        "Pruebas",
        folder.path(),
    )]));
    let (_, mut download) = files.start_download(path.to_str().unwrap()).unwrap();
    let start = Instant::now();
    let mut received = Vec::new();
    loop {
        let burst = download.source.read_burst(1024 * 1024).unwrap();
        for raw in burst.frames {
            if let Frame::Data { payload, .. } = Frame::parse(&raw).unwrap() {
                received.extend_from_slice(&payload);
            }
        }
        if burst.last {
            break;
        }
    }
    println!("archivo: 20 MB en {:?}", start.elapsed());
    assert!(received == whole, "no llego igual");
    files.end();
}

#[test]
fn an_agent_in_another_process_works_dies_and_another_takes_its_place() {
    let name = format!("NexusRemote.prueba.agente.{}", std::process::id());
    let core = Arc::new(RemoteDesktop::new().unwrap());
    let mut door = {
        let runtime = core.runtime();
        let _inside = runtime.enter();
        Door::open(&name, &[Sid::of_this_process().unwrap()]).unwrap()
    };
    for _ in 0..2 {
        let mut child = agent(&name);
        let expected = Expected::Process(child.id());
        let attacher = core.attacher();
        // La puerta va y vuelve, como con un agente detras de otro.
        let serving = core.runtime().spawn(async move {
            let lanes = door.lanes(&expected).await.unwrap();
            attacher.attach(lanes).await;
            door
        });
        wait_until("que llegue el agente", || core.is_attached());
        assert!(core.monitors().is_some());
        hands(&core);
        screen(&core);
        files(&core);
        child.kill().unwrap();
        child.wait().unwrap();
        wait_until("que se note que se fue", || !core.is_attached());
        assert!(
            core.injector()
                .inject(&ResolvedInput::MoveCursor { x: 0, y: 0 })
                .is_err()
        );
        door = core.runtime().block_on(serving).unwrap();
    }

    // Y si el que se va es el nucleo, el agente termina solo.
    let mut child = agent(&name);
    let expected = Expected::Process(child.id());
    let lanes = core.runtime().block_on(door.lanes(&expected)).unwrap();
    drop(lanes);
    assert!(child.wait().unwrap().success());
}
