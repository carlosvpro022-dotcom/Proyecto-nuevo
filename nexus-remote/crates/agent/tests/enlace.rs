//! Un nucleo y un agente hablando de verdad por sus cinco vias, sin Windows: los
//! caminos son de memoria, y el escritorio es de pruebas.

use std::path::Path;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use nexus_agent::{AgentLanes, CoreLanes, RemoteDesktop, Stream, serve};
use nexus_capture::{ScreenCapturer, SyntheticCapturer, error::CaptureError};
use nexus_clipboard::{Clipboard, ClipboardError, ClipboardResult, MAX_TEXT_BYTES};
use nexus_core::QualityProfile;
use nexus_core::monitor::{MonitorInfo, MonitorLayout};
use nexus_core::protocol::control::{ControlResponse, HostEvent, TransferState};
use nexus_core::protocol::input::{KeyState, PointerButton};
use nexus_file_transfer::{AccessPolicy, MAX_FRAME_BYTES, SharedRoot};
use nexus_host_core::desktop::{Desktop, LocalDesktop};
use nexus_host_core::files::{Files, TransferOutcome, TransferReport};
use nexus_host_core::runtime::{InjectorSource, RecordingInjectors};
use nexus_host_core::screen::{CapturerSource, ScreenCommand, ScreenOutput};
use nexus_input::{InputError, InputInjector, InputResult, ResolvedInput};
use tokio::task::JoinHandle;

const CLICK: ResolvedInput = ResolvedInput::Button {
    button: PointerButton::Left,
    state: KeyState::Down,
};

fn screens() -> MonitorLayout {
    MonitorLayout(vec![MonitorInfo {
        index: 0,
        name: "Principal".to_owned(),
        width: 320,
        height: 200,
        origin_x: 0,
        origin_y: 0,
        scale_percent: 100,
        refresh_hz: Some(60),
        is_primary: true,
    }])
}

struct Screen;

impl CapturerSource for Screen {
    fn create(&self) -> Result<Box<dyn ScreenCapturer>, CaptureError> {
        Ok(Box::new(SyntheticCapturer::new(screens())))
    }

    fn monitors(&self) -> Option<MonitorLayout> {
        Some(screens())
    }
}

/// Un portapapeles que recuerda lo ultimo entre una prueba y su agente.
static COPIED: Mutex<Option<String>> = Mutex::new(None);

struct Pocket;

impl Clipboard for Pocket {
    fn name(&self) -> &'static str {
        "bolsillo"
    }
    fn read_text(&mut self) -> ClipboardResult<String> {
        COPIED.lock().unwrap().clone().ok_or(ClipboardError::Empty)
    }
    fn write_text(&mut self, text: &str) -> ClipboardResult<()> {
        *COPIED.lock().unwrap() = Some(text.to_owned());
        Ok(())
    }
    fn probe(&mut self) -> ClipboardResult<bool> {
        Ok(COPIED.lock().unwrap().is_some())
    }
}

struct Pair {
    core: RemoteDesktop,
    attached: JoinHandle<()>,
    agent: JoinHandle<()>,
}

impl Pair {
    async fn new(desktop: LocalDesktop) -> Self {
        let core = RemoteDesktop::new().unwrap();
        let (attached, agent) = join(&core, desktop).await;
        Self {
            core,
            attached,
            agent,
        }
    }
}

/// Une otro agente al mismo nucleo.
async fn join(core: &RemoteDesktop, desktop: LocalDesktop) -> (JoinHandle<()>, JoinHandle<()>) {
    let mut near: Vec<Stream> = Vec::new();
    let mut far: Vec<Stream> = Vec::new();
    for _ in 0..5 {
        let (a, b) = tokio::io::duplex(64 * 1024);
        near.push(Box::new(a));
        far.push(Box::new(b));
    }
    let near: [Stream; 5] = near.try_into().ok().unwrap();
    let far: [Stream; 5] = far.try_into().ok().unwrap();
    let way_in = core.attacher();
    let attached = core
        .runtime()
        .spawn(async move { way_in.attach(CoreLanes::new(near)).await });
    let agent = tokio::spawn(serve(Arc::new(desktop), AgentLanes::new(far)));
    while !core.is_attached() {
        tokio::time::sleep(Duration::from_millis(1)).await;
    }
    (attached, agent)
}

fn desktop(hands: &RecordingInjectors) -> LocalDesktop {
    LocalDesktop {
        injectors: Arc::new(hands.clone()),
        capturers: Arc::new(Screen),
        clipboards: || Box::new(Pocket),
        ..Default::default()
    }
}

/// Lo que en el nucleo ocurre en un hilo que puede esperar.
async fn blocking<T: Send + 'static>(work: impl FnOnce() -> T + Send + 'static) -> T {
    tokio::task::spawn_blocking(work).await.unwrap()
}

fn share(path: &Path) -> AccessPolicy {
    AccessPolicy::new(vec![SharedRoot::writable("Pruebas", path)])
}

#[tokio::test(flavor = "multi_thread")]
async fn the_hands_arrive_in_order_and_the_clipboard_both_ways() {
    let hands = RecordingInjectors::default();
    let pair = Pair::new(desktop(&hands)).await;
    let (mut injector, mut clipboard) = (pair.core.injector(), pair.core.clipboard());
    blocking(move || {
        for x in 0..500 {
            injector
                .inject(&ResolvedInput::MoveCursor { x, y: -x })
                .unwrap();
        }
        injector.release_all().unwrap();

        *COPIED.lock().unwrap() = None;
        assert!(!clipboard.probe().unwrap());
        assert!(matches!(clipboard.read_text(), Err(ClipboardError::Empty)));
        clipboard.write_text("ñ €\r\n😀").unwrap();
        assert!(clipboard.probe().unwrap());
        assert_eq!(clipboard.read_text().unwrap(), "ñ €\r\n😀");
        // Lo que no cabe se dice, en los dos sentidos, y el enlace sigue.
        let long = "x".repeat(MAX_TEXT_BYTES + 1);
        assert!(matches!(
            clipboard.write_text(&long),
            Err(ClipboardError::TooLarge { .. })
        ));
        *COPIED.lock().unwrap() = Some(long);
        assert!(matches!(
            clipboard.read_text(),
            Err(ClipboardError::TooLarge { size_bytes, .. }) if size_bytes == MAX_TEXT_BYTES + 1
        ));
        // Entero, lo que cabe justo.
        let fits = "\u{1}".repeat(MAX_TEXT_BYTES);
        clipboard.write_text(&fits).unwrap();
        assert_eq!(clipboard.read_text().unwrap(), fits);
    })
    .await;
    let moved: Vec<_> = (0..500)
        .map(|x| ResolvedInput::MoveCursor { x, y: -x })
        .collect();
    assert_eq!(hands.recorded(), moved);
    assert_eq!(hands.releases(), 1);
    assert_eq!(pair.core.monitors(), Some(screens()));
}

#[derive(Clone, Default)]
struct Refusing(Arc<AtomicUsize>);

impl InjectorSource for Refusing {
    fn create(&self) -> Box<dyn InputInjector + Send> {
        Box::new(self.clone())
    }
}

impl InputInjector for Refusing {
    fn name(&self) -> &'static str {
        "se niega"
    }
    fn inject(&mut self, _: &ResolvedInput) -> InputResult<()> {
        let code = "Raro".to_owned();
        Err(match self.0.fetch_add(1, Ordering::SeqCst) {
            0 => InputError::UnmappedKey { code },
            1 => InputError::UnknownMonitor { index: 7 },
            2 => InputError::InvalidEvent(code),
            3 => InputError::UnsupportedPlatform {
                platform: std::env::consts::OS,
            },
            _ => InputError::SystemRejected(code),
        })
    }
    fn release_all(&mut self) -> InputResult<()> {
        Ok(())
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn a_refusal_says_the_same_as_without_an_agent() {
    let pair = Pair::new(LocalDesktop {
        injectors: Arc::new(Refusing::default()),
        ..Default::default()
    })
    .await;
    let mut remote = pair.core.injector();
    let mut local = Refusing::default();
    for _ in 0..5 {
        assert_eq!(
            remote.inject(&CLICK).unwrap_err().to_string(),
            local.inject(&CLICK).unwrap_err().to_string()
        );
    }
}

/// Las pantallas que va dando, hasta `until`.
fn watch(
    core: &Arc<RemoteDesktop>,
) -> (
    std::sync::mpsc::Sender<ScreenCommand>,
    tokio::sync::mpsc::Receiver<ScreenOutput>,
    std::thread::JoinHandle<()>,
) {
    let (orders, inbox) = std::sync::mpsc::channel();
    let (outbox, frames) = tokio::sync::mpsc::channel(2);
    let core = Arc::clone(core);
    let profile = QualityProfile::default();
    let thread = std::thread::spawn(move || core.serve_screen(0, &profile, &inbox, &outbox));
    (orders, frames, thread)
}

async fn frame(frames: &mut tokio::sync::mpsc::Receiver<ScreenOutput>) -> (Instant, bool) {
    loop {
        let output = tokio::time::timeout(Duration::from_secs(10), frames.recv()).await;
        match output.expect("no llega nada").expect("se cerro") {
            ScreenOutput::Frame {
                data,
                captured_at,
                keyframe,
            } => {
                assert!(data.len() > 4);
                return (captured_at, keyframe);
            }
            ScreenOutput::Refused { .. } => {}
            ScreenOutput::Broken { detail } => panic!("{detail}"),
        }
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn the_screen_starts_obeys_stops_and_starts_again() {
    let pair = Pair::new(desktop(&RecordingInjectors::default())).await;
    let core = Arc::new(pair.core);
    for _ in 0..3 {
        let (orders, mut frames, thread) = watch(&core);
        let (first, keyframe) = frame(&mut frames).await;
        assert!(keyframe && first <= Instant::now());
        orders.send(ScreenCommand::Keyframe).unwrap();
        let mut last = first;
        loop {
            let (at, keyframe) = frame(&mut frames).await;
            assert!(at >= last && at <= Instant::now());
            last = at;
            if keyframe {
                break;
            }
        }
        // Al soltar las ordenes, para, y el sitio queda libre para el siguiente.
        drop(orders);
        while frames.recv().await.is_some() {}
        blocking(move || thread.join().unwrap()).await;
    }
    assert!(core.is_attached());
}

fn save(frames: Vec<Vec<u8>>, into: &mut Vec<u8>) {
    for raw in frames {
        if let nexus_file_transfer::Frame::Data { payload, .. } =
            nexus_file_transfer::Frame::parse(&raw).unwrap()
        {
            into.extend_from_slice(&payload);
        }
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn files_go_and_come_whole_and_the_agent_checks_the_folders_itself() {
    let folder = tempfile::tempdir().unwrap();
    let whole: Vec<u8> = (0..3_000_000_u32).flat_map(u32::to_le_bytes).collect();
    std::fs::write(folder.path().join("grande.bin"), &whole).unwrap();
    let pair = Pair::new(desktop(&RecordingInjectors::default())).await;
    let mut files = pair.core.files();
    let here = folder.path().to_owned();
    blocking(move || {
        let wanted = here.join("grande.bin");
        let wanted = wanted.to_str().unwrap();
        // Nadie ha compartido nada todavia.
        assert_eq!(
            files.start_download(wanted).unwrap_err().code,
            "access_denied"
        );
        assert!(files.set_policy(share(&here)).is_empty());
        assert_eq!(
            files.start_download("/etc/passwd").unwrap_err().code,
            "access_denied"
        );
        let ControlResponse::DirListing { entries, .. } =
            files.list(here.to_str().unwrap(), 0).unwrap()
        else {
            panic!("no es una carpeta")
        };
        assert_eq!(entries.len(), 1);

        let (_, mut download) = files.start_download(wanted).unwrap();
        assert_eq!(files.active_count(), 1);
        let mut received = Vec::new();
        loop {
            let burst = download.source.read_burst(700_000).unwrap();
            save(burst.frames, &mut received);
            if burst.last {
                break;
            }
        }
        assert!(received == whole, "no llego igual");
        let report = TransferReport {
            transfer_id: download.transfer_id,
            sent_bytes: whole.len() as u64,
            outcome: Some(TransferOutcome::Completed),
        };
        assert!(matches!(
            files.on_report(&report),
            Some(HostEvent::TransferProgress {
                state: TransferState::Completed,
                ..
            })
        ));
        assert_eq!(files.active_count(), 0);
        upload(files.as_mut(), &here, &received);

        // Uno demasiado grande lo manda el dispositivo: se rechaza y se sigue.
        let huge = vec![0; MAX_FRAME_BYTES + 1];
        assert_eq!(files.on_frame(&huge).unwrap_err().code, "bad_transfer");
        assert!(files.list("", 0).is_ok());
    })
    .await;
}

fn upload(files: &mut dyn Files, folder: &Path, bytes: &[u8]) {
    let bytes = &bytes[..1_000_000];
    let source = folder.join("origen.bin");
    std::fs::write(&source, bytes).unwrap();
    let target = folder.join("subido.bin");
    let ControlResponse::TransferAccepted { transfer_id, .. } = files
        .start_upload(target.to_str().unwrap(), bytes.len() as u64)
        .unwrap()
    else {
        panic!("no se acepto")
    };
    let mut reader = nexus_file_transfer::ChunkReader::open(transfer_id, &source).unwrap();
    let mut last = None;
    while let Some(frame) = reader.next_frame_up_to(64 * 1024).unwrap() {
        last = files.on_frame(&frame.encode()).unwrap();
    }
    assert!(matches!(
        last,
        Some(HostEvent::TransferProgress {
            state: TransferState::Completed,
            ..
        })
    ));
    assert!(std::fs::read(&target).unwrap() == bytes);
}

#[tokio::test(flavor = "multi_thread")]
async fn a_folder_no_longer_shared_cuts_its_download() {
    let folder = tempfile::tempdir().unwrap();
    std::fs::write(folder.path().join("a.bin"), vec![7; 3_000_000]).unwrap();
    let pair = Pair::new(desktop(&RecordingInjectors::default())).await;
    let mut files = pair.core.files();
    let here = folder.path().to_owned();
    blocking(move || {
        files.set_policy(share(&here));
        let wanted = here.join("a.bin");
        let (_, mut download) = files.start_download(wanted.to_str().unwrap()).unwrap();
        download.source.read_burst(100_000).unwrap();
        let told = files.set_policy(AccessPolicy::empty());
        assert_eq!(told.len(), 1);
        assert!(download.cancelled.load(Ordering::Relaxed));
        assert!(
            download.source.read_burst(100_000).is_err(),
            "aun se puede leer"
        );
    })
    .await;
}

#[tokio::test(flavor = "multi_thread")]
async fn without_an_agent_everything_says_so_and_with_a_new_one_it_goes_on() {
    let folder = tempfile::tempdir().unwrap();
    std::fs::write(folder.path().join("a.bin"), vec![7; 3_000_000]).unwrap();
    let old = RecordingInjectors::default();
    let pair = Pair::new(desktop(&old)).await;
    let core = Arc::new(pair.core);
    let (_orders, mut frames, _thread) = watch(&core);
    frame(&mut frames).await;

    let (mut files, mut injector) = (core.files(), core.injector());
    let here = folder.path().to_owned();
    files.set_policy(share(&here));
    let wanted = here.join("a.bin").to_str().unwrap().to_owned();
    let (_, mut download) = files.start_download(&wanted).unwrap();
    let upload = here.join("b.bin");
    files
        .start_upload(upload.to_str().unwrap(), 1_000_000)
        .unwrap();
    injector.inject(&CLICK).unwrap();

    // El agente desaparece, como al cerrar la sesion de Windows.
    pair.agent.abort();
    pair.attached.await.unwrap();
    assert!(!core.is_attached());
    let error = injector.inject(&CLICK).unwrap_err().to_string();
    assert!(error.contains("no hay ninguna sesión"), "{error}");
    assert!(files.list("", 0).is_err());
    assert!(core.monitors().is_none());
    assert!(download.source.read_burst(1_000).is_err());

    // Llega otro: la pantalla vuelve sola y las carpetas son las mismas.
    let new = RecordingInjectors::default();
    let (_attached, _agent) = join(&core, desktop(&new)).await;
    while frames.try_recv().is_ok() {}
    let (_, keyframe) = frame(&mut frames).await;
    assert!(keyframe, "sin uno completo no se ve nada");
    injector.inject(&CLICK).unwrap();
    assert_eq!(new.recorded(), [CLICK]);
    assert!(files.list(here.to_str().unwrap(), 0).is_ok());
    let report = TransferReport {
        transfer_id: download.transfer_id,
        sent_bytes: 5,
        outcome: Some(TransferOutcome::Failed("se fue".to_owned())),
    };
    // La que llevaba el otro consta como fallida, y una sola vez.
    assert!(matches!(
        files.on_report(&report),
        Some(HostEvent::TransferProgress {
            state: TransferState::Failed,
            ..
        })
    ));
    assert!(files.on_report(&report).is_none());
}

/// Lo que se ha ensenado en el escritorio, en orden.
static SHOWN: Mutex<Vec<Option<String>>> = Mutex::new(Vec::new());

#[tokio::test(flavor = "multi_thread")]
async fn whoever_is_connected_is_shown_also_by_an_agent_that_arrives_later() {
    let announcing = || LocalDesktop {
        announcer: |who| SHOWN.lock().unwrap().push(who.map(str::to_owned)),
        ..desktop(&RecordingInjectors::default())
    };
    let shown = async |expected: &[Option<&str>]| {
        for _ in 0..500 {
            if SHOWN.lock().unwrap().len() >= expected.len() {
                break;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
        let shown = SHOWN.lock().unwrap().clone();
        assert_eq!(
            shown.iter().map(Option::as_deref).collect::<Vec<_>>(),
            expected
        );
    };
    let pair = Pair::new(announcing()).await;
    let core = Arc::new(pair.core);
    core.announce(Some("iPad"));
    shown(&[Some("iPad")]).await;
    pair.agent.abort();
    pair.attached.await.unwrap();
    // El que se va lo quita, y el que llega lo vuelve a poner.
    shown(&[Some("iPad"), None]).await;
    let (_attached, _agent) = join(&core, announcing()).await;
    shown(&[Some("iPad"), None, Some("iPad")]).await;
    core.announce(None);
    shown(&[Some("iPad"), None, Some("iPad"), None]).await;
}

#[tokio::test(flavor = "multi_thread")]
async fn when_the_service_goes_the_agent_lets_go_of_everything_and_ends() {
    let folder = tempfile::tempdir().unwrap();
    let hands = RecordingInjectors::default();
    let pair = Pair::new(desktop(&hands)).await;
    let core = Arc::new(pair.core);
    let (orders, mut frames, thread) = watch(&core);
    frame(&mut frames).await;
    let mut files = core.files();
    files.set_policy(share(folder.path()));
    let target = folder.path().join("a-medias.bin");
    files
        .start_upload(target.to_str().unwrap(), 1_000_000)
        .unwrap();
    assert_eq!(std::fs::read_dir(folder.path()).unwrap().count(), 1);

    drop((orders, frames));
    blocking(move || thread.join().unwrap()).await;
    drop((files, core));
    tokio::time::timeout(Duration::from_secs(5), pair.agent)
        .await
        .expect("el agente sigue ahi")
        .unwrap();
    assert_eq!(hands.releases(), 1, "se quedarian teclas pulsadas");
    assert_eq!(
        std::fs::read_dir(folder.path()).unwrap().count(),
        0,
        "quedo una subida a medias"
    );
}
