//! El lado del nucleo: un escritorio que esta en otro proceso.

use std::collections::HashMap;
use std::io;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::mpsc::{Receiver, TryRecvError};
use std::sync::{Arc, PoisonError};
use std::time::{Duration, Instant};

use nexus_clipboard::{Clipboard, ClipboardError, ClipboardResult, check_text};
use nexus_core::monitor::MonitorLayout;
use nexus_core::protocol::control::{ControlResponse, HostEvent, PowerAction, TransferState};
use nexus_core::{QualityProfile, TransferId};
use nexus_file_transfer::{AccessPolicy, FileError, MAX_FRAME_BYTES};
use nexus_host_core::desktop::Desktop;
use nexus_host_core::files::{
    Burst, Download, DownloadSource, FileRefusal, Files, TransferOutcome, TransferReport,
};
use nexus_host_core::screen::{ScreenCommand, ScreenOutput};
use nexus_host_core::sound::{SoundControl, SoundOutput};
use nexus_input::{InputError, InputInjector, InputResult, ResolvedInput};
use nexus_local_channel::{Channel, ChannelResult};
use nexus_power::{PowerControl, PowerError, PowerResult};
use tokio::runtime::{Builder, Handle, Runtime};
use tokio::sync::mpsc::Sender;
use tokio::sync::{Mutex, watch};

use crate::line::{EndOnDrop, Ended, Line};
use crate::wire::{
    CoreLanes, FilesAnswer, FilesAsk, FilesReply, HandsAsk, HandsReply, ScreenAsk, ScreenTell,
    SlowAsk, SlowReply, SoundAsk, SoundTell, Stream,
};

/// Lo que se le dice a quien se conecta cuando no hay agente.
const NOBODY: &str = "no hay ninguna sesión de Windows abierta en este equipo";

/// Lo que puede tardar el raton en contestar.
const HANDS_PATIENCE: Duration = Duration::from_secs(2);
/// Lo que puede tardar el disco en contestar a la sesion, que espera.
const FILES_PATIENCE: Duration = Duration::from_secs(10);
/// Lo que puede tardar una lectura, a la que no espera nadie mas.
const SLOW_PATIENCE: Duration = Duration::from_secs(30);
/// Lo que se espera a un agente nuevo antes de decir que la pantalla se perdio.
const COMEBACK: Duration = Duration::from_secs(5);
/// Lo que se espera a que pare lo que se pidio parar.
const STOPPING: Duration = Duration::from_secs(3);
/// Cada cuanto se miran las ordenes de la sesion para la pantalla y el sonido.
const TICK: Duration = Duration::from_millis(10);

/// El enlace con un agente. Se acaba entero: no hay medio agente.
struct Link {
    hands: Line<HandsAsk, HandsReply>,
    files: Line<FilesAsk, FilesReply>,
    slow: Line<SlowAsk, SlowReply>,
    screen: Mutex<Channel<Stream, ScreenTell, ScreenAsk>>,
    sound: Mutex<Channel<Stream, SoundTell, SoundAsk>>,
    ended: Ended,
}

fn is_alive(link: &Arc<Link>) -> bool {
    !link.ended.is_over()
}

#[derive(Clone)]
struct Shared {
    current: watch::Sender<Option<Arc<Link>>>,
    /// Quien esta conectado, para decirselo tambien al agente que llegue a mitad.
    ///
    /// El cerrojo se tiene mientras se dice: si no, un aviso viejo podria llegar despues
    /// de uno nuevo y quedarse puesto.
    who: Arc<std::sync::Mutex<Option<String>>>,
    runtime: Handle,
}

impl Shared {
    fn link(&self) -> Option<Arc<Link>> {
        self.current.borrow().clone().filter(is_alive)
    }

    /// El agente que haya, o el que llegue pronto.
    async fn link_soon(&self) -> Option<Arc<Link>> {
        let mut current = self.current.subscribe();
        let arrived = current.wait_for(|link| link.as_ref().is_some_and(is_alive));
        tokio::time::timeout(COMEBACK, arrived)
            .await
            .ok()?
            .ok()?
            .clone()
    }

    fn who(&self) -> std::sync::MutexGuard<'_, Option<String>> {
        self.who.lock().unwrap_or_else(PoisonError::into_inner)
    }

    fn hands(&self, ask: HandsAsk, data: Vec<u8>) -> Option<(HandsReply, Vec<u8>)> {
        let (reply, mut text) = self.link()?.hands.ask(ask, data)?;
        Some((reply, std::mem::take(&mut *text)))
    }
}

/// Un escritorio que esta en otro proceso, mientras haya un agente en el.
///
/// Sin agente nada falla de golpe: cada cosa contesta que no hay nadie, y en cuanto
/// llega uno nuevo se sigue con el.
pub struct RemoteDesktop {
    shared: Shared,
    /// Las vias no van en el ejecutor de la sesion, porque esta se para a esperarlas.
    runtime: Option<Runtime>,
}

impl RemoteDesktop {
    /// Sin ningun agente todavia.
    ///
    /// # Errors
    ///
    /// Si el sistema no deja crear los hilos de las vias.
    pub fn new() -> io::Result<Self> {
        let runtime = Builder::new_multi_thread()
            .worker_threads(2)
            .thread_name("nexus-agente")
            .enable_all()
            .build()?;
        Ok(Self {
            shared: Shared {
                current: watch::Sender::new(None),
                who: Arc::default(),
                runtime: runtime.handle().clone(),
            },
            runtime: Some(runtime),
        })
    }

    /// Donde hay que abrir las vias y llamar a [`Self::attach`].
    #[must_use]
    pub fn runtime(&self) -> Handle {
        self.shared.runtime.clone()
    }

    /// Por donde se atiende a los agentes segun llegan.
    #[must_use]
    pub fn attacher(&self) -> Attacher {
        Attacher(self.shared.clone())
    }

    /// Si hay un agente ahora mismo.
    #[must_use]
    pub fn is_attached(&self) -> bool {
        self.shared.link().is_some()
    }
}

impl Drop for RemoteDesktop {
    fn drop(&mut self) {
        if let Some(link) = self.shared.link() {
            link.ended.end();
        }
        if let Some(runtime) = self.runtime.take() {
            // Esperar aqui no se puede: quien lo suelta puede ser otro ejecutor.
            runtime.shutdown_background();
        }
    }
}

/// Pone agentes al servicio de un [`RemoteDesktop`].
#[derive(Clone)]
pub struct Attacher(Shared);

impl Attacher {
    /// Usa este agente hasta que se vaya, o hasta que se deje de esperar a esta funcion.
    /// Si habia otro, lo despide.
    ///
    /// Quien llama ya ha comprobado quien es: aqui solo llegan sus vias.
    pub async fn attach(&self, lanes: CoreLanes) {
        let ended = Ended::new();
        let _end = EndOnDrop(ended.clone());
        let runtime = &self.0.runtime;
        let link = Arc::new(Link {
            hands: Line::open(runtime, lanes.hands, &ended, HANDS_PATIENCE),
            files: Line::open(runtime, lanes.files, &ended, FILES_PATIENCE),
            slow: Line::open(runtime, lanes.slow, &ended, SLOW_PATIENCE),
            screen: Mutex::new(lanes.screen),
            sound: Mutex::new(lanes.sound),
            ended: ended.clone(),
        });
        tracing::info!("hay un agente en el escritorio");
        if let Some(before) = self.0.current.send_replace(Some(Arc::clone(&link))) {
            before.ended.end();
        }
        let shared = self.0.clone();
        runtime.spawn_blocking(move || {
            let who = shared.who();
            if who.is_some() {
                shared.hands(HandsAsk::Announce(who.clone()), Vec::new());
            }
        });
        ended.wait().await;
        self.0.current.send_if_modified(|current| {
            let mine = current.as_ref().is_some_and(|now| Arc::ptr_eq(now, &link));
            if mine {
                *current = None;
            }
            mine
        });
        tracing::info!("el agente del escritorio se fue");
    }
}

impl Desktop for RemoteDesktop {
    fn monitors(&self) -> Option<MonitorLayout> {
        match self.shared.link()?.slow.ask(SlowAsk::Monitors, Vec::new()) {
            Some((SlowReply::Monitors(layout), _)) => layout,
            _ => None,
        }
    }

    fn serve_screen(
        &self,
        monitor: u8,
        profile: &QualityProfile,
        commands: &Receiver<ScreenCommand>,
        frames: &Sender<ScreenOutput>,
    ) {
        let mut wanted = Wanted {
            monitor,
            profile: *profile,
            still_scale: None,
        };
        self.shared.runtime.block_on(async {
            loop {
                let link = tokio::select! {
                    () = frames.closed() => return,
                    link = self.shared.link_soon() => link,
                };
                let Some(link) = link else {
                    let detail = NOBODY.to_owned();
                    let _ = frames.send(ScreenOutput::Broken { detail }).await;
                    return;
                };
                if matches!(
                    watch_screen(&link, &mut wanted, commands, frames).await,
                    Ok(true)
                ) {
                    return;
                }
                link.ended.end();
            }
        });
    }

    fn serve_sound(&self, control: &SoundControl, output: &Sender<SoundOutput>) {
        self.shared.runtime.block_on(async {
            while !control.is_stopped() && !output.is_closed() {
                let Some(link) = self.shared.link_soon().await else {
                    let detail = NOBODY.to_owned();
                    let _ = output.send(SoundOutput::Broken { detail }).await;
                    return;
                };
                if matches!(listen(&link, control, output).await, Ok(true)) {
                    return;
                }
                link.ended.end();
            }
        });
    }

    fn injector(&self) -> Box<dyn InputInjector + Send> {
        Box::new(RemoteInjector(self.shared.clone()))
    }

    fn clipboard(&self) -> Box<dyn Clipboard> {
        Box::new(RemoteClipboard(self.shared.clone()))
    }

    fn power(&self) -> Box<dyn PowerControl> {
        Box::new(RemotePower(self.shared.clone()))
    }

    fn files(&self) -> Box<dyn Files> {
        Box::new(RemoteFiles {
            shared: self.shared.clone(),
            link: None,
            policy: AccessPolicy::empty(),
            downloads: HashMap::new(),
            active: 0,
        })
    }

    fn announce(&self, who: Option<&str>) {
        let mut now = self.shared.who();
        *now = who.map(str::to_owned);
        self.shared
            .hands(HandsAsk::Announce(now.clone()), Vec::new());
    }
}

/// Lo ultimo que pidio la sesion, para pedirselo igual a otro agente.
struct Wanted {
    monitor: u8,
    profile: QualityProfile,
    still_scale: Option<u8>,
}

impl Wanted {
    fn note(&mut self, command: &ScreenCommand) -> ScreenAsk {
        match *command {
            ScreenCommand::Quality(profile, still_scale) => {
                self.profile = profile;
                self.still_scale = Some(still_scale);
                ScreenAsk::Quality {
                    profile,
                    still_scale,
                }
            }
            ScreenCommand::Monitor(monitor) => {
                self.monitor = monitor;
                ScreenAsk::Monitor(monitor)
            }
            ScreenCommand::Keyframe => ScreenAsk::Keyframe,
        }
    }
}

/// Sirve la pantalla por este enlace. `true` si termino, y `false` si se perdio el
/// enlace y toca seguir con otro.
async fn watch_screen(
    link: &Link,
    wanted: &mut Wanted,
    commands: &Receiver<ScreenCommand>,
    frames: &Sender<ScreenOutput>,
) -> ChannelResult<bool> {
    let mut channel = link.screen.lock().await;
    // Antes de pedirlo: los fotogramas se cuentan desde que el agente lo recibe, y asi
    // ninguno parece capturado en el futuro.
    let started = Instant::now();
    channel
        .send(&ScreenAsk::Start {
            monitor: wanted.monitor,
            profile: wanted.profile,
        })
        .await?;
    if let Some(still_scale) = wanted.still_scale {
        let profile = wanted.profile;
        channel
            .send(&ScreenAsk::Quality {
                profile,
                still_scale,
            })
            .await?;
    }
    let mut stop_by = None;
    let mut tick = tokio::time::interval(TICK);
    loop {
        tokio::select! {
            () = link.ended.wait() => return Ok(false),
            told = channel.recv_with() => {
                let Some((told, mut data)) = told? else { return Ok(false) };
                let output = match told {
                    ScreenTell::Frame { at_us, keyframe } => ScreenOutput::Frame {
                        data: std::mem::take(&mut *data),
                        captured_at: started + Duration::from_micros(at_us),
                        keyframe,
                    },
                    ScreenTell::Refused(detail) => ScreenOutput::Refused { detail },
                    ScreenTell::Broken(detail) => ScreenOutput::Broken { detail },
                    ScreenTell::Stopped => return Ok(true),
                };
                let is_frame = matches!(output, ScreenOutput::Frame { .. });
                // Con la sesion cerrada no hay a quien darselo; se vera en la vuelta
                // siguiente.
                let _ = frames.send(output).await;
                if is_frame {
                    channel.send(&ScreenAsk::Taken).await?;
                }
            }
            _ = tick.tick() => {
                if let Some(by) = stop_by {
                    if Instant::now() > by {
                        tracing::error!("el agente no deja de capturar");
                        link.ended.end();
                        return Ok(true);
                    }
                    continue;
                }
                let mut stop = frames.is_closed();
                while !stop {
                    match commands.try_recv() {
                        Ok(command) => channel.send(&wanted.note(&command)).await?,
                        Err(TryRecvError::Empty) => break,
                        Err(TryRecvError::Disconnected) => stop = true,
                    }
                }
                if stop {
                    stop_by = Some(Instant::now() + STOPPING);
                    channel.send(&ScreenAsk::Stop).await?;
                }
            }
        }
    }
}

/// Sirve el sonido por este enlace. Devuelve lo mismo que [`watch_screen`].
async fn listen(
    link: &Link,
    control: &SoundControl,
    output: &Sender<SoundOutput>,
) -> ChannelResult<bool> {
    let mut channel = link.sound.lock().await;
    let mut kbps = control.kbps();
    channel.send(&SoundAsk::Start(kbps)).await?;
    let mut stop_by = None;
    let mut tick = tokio::time::interval(TICK);
    loop {
        tokio::select! {
            () = link.ended.wait() => return Ok(false),
            told = channel.recv_with() => {
                let Some((told, mut data)) = told? else { return Ok(false) };
                match told {
                    // Si no cabe se tira: el sonido que llega tarde no sirve.
                    SoundTell::Packet(skipped) => {
                        let data = std::mem::take(&mut *data);
                        let _ = output.try_send(SoundOutput::Packet { data, skipped });
                    }
                    SoundTell::Broken(detail) => {
                        let _ = output.send(SoundOutput::Broken { detail }).await;
                    }
                    SoundTell::Stopped => return Ok(true),
                }
            }
            _ = tick.tick() => {
                if let Some(by) = stop_by {
                    if Instant::now() > by {
                        tracing::error!("el agente no deja de capturar el sonido");
                        link.ended.end();
                        return Ok(true);
                    }
                } else if control.is_stopped() || output.is_closed() {
                    stop_by = Some(Instant::now() + STOPPING);
                    channel.send(&SoundAsk::Stop).await?;
                } else if control.kbps() != kbps {
                    kbps = control.kbps();
                    channel.send(&SoundAsk::Rate(kbps)).await?;
                }
            }
        }
    }
}

struct RemoteInjector(Shared);

impl RemoteInjector {
    fn ask(&self, ask: HandsAsk) -> InputResult<()> {
        match self.0.hands(ask, Vec::new()) {
            Some((HandsReply::Done, _)) => Ok(()),
            Some((HandsReply::Input(fault), _)) => Err(fault.into()),
            _ => Err(InputError::SystemRejected(NOBODY.to_owned())),
        }
    }
}

impl InputInjector for RemoteInjector {
    fn name(&self) -> &'static str {
        "agente"
    }

    fn inject(&mut self, input: &ResolvedInput) -> InputResult<()> {
        self.ask(HandsAsk::Input(input.clone()))
    }

    fn release_all(&mut self) -> InputResult<()> {
        // Un agente que se va suelta lo suyo: sin agente no queda nada pulsado.
        if self.0.link().is_none() {
            return Ok(());
        }
        self.ask(HandsAsk::Release)
    }
}

struct RemoteClipboard(Shared);

impl RemoteClipboard {
    fn ask(&self, ask: HandsAsk, data: Vec<u8>) -> ClipboardResult<(HandsReply, Vec<u8>)> {
        match self.0.hands(ask, data) {
            Some((HandsReply::Clipboard(fault), _)) => Err(fault.into()),
            Some(reply) => Ok(reply),
            None => Err(ClipboardError::System(NOBODY.to_owned())),
        }
    }
}

impl Clipboard for RemoteClipboard {
    fn name(&self) -> &'static str {
        "agente"
    }

    fn read_text(&mut self) -> ClipboardResult<String> {
        let (_, text) = self.ask(HandsAsk::ClipboardRead, Vec::new())?;
        String::from_utf8(text).map_err(|_| ClipboardError::System("texto ilegible".to_owned()))
    }

    fn write_text(&mut self, text: &str) -> ClipboardResult<()> {
        // Aqui y no solo en la sesion: uno demasiado largo no cabria en la via.
        check_text(text)?;
        self.ask(HandsAsk::ClipboardWrite, text.as_bytes().to_vec())
            .map(drop)
    }

    fn probe(&mut self) -> ClipboardResult<bool> {
        let (reply, _) = self.ask(HandsAsk::ClipboardProbe, Vec::new())?;
        Ok(matches!(reply, HandsReply::HasText(true)))
    }
}

struct RemotePower(Shared);

impl PowerControl for RemotePower {
    fn name(&self) -> &'static str {
        "agente"
    }

    fn execute(&mut self, action: PowerAction) -> PowerResult<()> {
        match self.0.hands(HandsAsk::Power(action), Vec::new()) {
            Some((HandsReply::Done, _)) => Ok(()),
            Some((HandsReply::Power(fault), _)) => Err(fault.into()),
            _ => Err(PowerError::System(NOBODY.to_owned())),
        }
    }
}

struct RemoteFiles {
    shared: Shared,
    /// El agente que abrio lo que hay abierto.
    link: Option<Arc<Link>>,
    policy: AccessPolicy,
    /// Descargas en curso: con que se cancelan y cuanto ocupan.
    downloads: HashMap<TransferId, (Arc<AtomicBool>, u64)>,
    active: usize,
}

impl RemoteFiles {
    fn call(&mut self, ask: FilesAsk, data: Vec<u8>) -> Result<FilesAnswer, FileRefusal> {
        let nobody = || FileRefusal {
            code: "io".to_owned(),
            message: NOBODY.to_owned(),
        };
        let link = self.shared.link().ok_or_else(nobody)?;
        if self.link.as_ref().is_none_or(|l| !Arc::ptr_eq(l, &link)) {
            // Un agente nuevo no sabe que se comparte.
            let open = FilesAsk::Open(self.policy.clone());
            link.files.ask(open, Vec::new()).ok_or_else(nobody)?;
            self.link = Some(Arc::clone(&link));
        }
        let (reply, _) = link.files.ask(ask, data).ok_or_else(nobody)?;
        self.active = reply.active;
        match reply.answer {
            FilesAnswer::Refused { code, message } => Err(FileRefusal { code, message }),
            answer => {
                if let FilesAnswer::Events(events) = &answer {
                    for event in events {
                        self.settle(event);
                    }
                }
                Ok(answer)
            }
        }
    }

    /// Las descargas que terminan dejan de enviarse.
    fn settle(&mut self, event: &HostEvent) {
        if let HostEvent::TransferProgress {
            transfer_id, state, ..
        } = event
            && state.is_final()
            && let Some((cancelled, _)) = self.downloads.remove(transfer_id)
        {
            cancelled.store(true, Ordering::Relaxed);
        }
    }

    fn events(&mut self, ask: FilesAsk, data: Vec<u8>) -> Result<Vec<HostEvent>, FileRefusal> {
        match self.call(ask, data)? {
            FilesAnswer::Events(events) => Ok(events),
            _ => Err(nonsense()),
        }
    }

    fn response(&mut self, ask: FilesAsk) -> Result<ControlResponse, FileRefusal> {
        match self.call(ask, Vec::new())? {
            FilesAnswer::Response(response) => Ok(*response),
            _ => Err(nonsense()),
        }
    }
}

/// El agente contesto otra cosa.
fn nonsense() -> FileRefusal {
    tracing::error!("el agente contesto algo que no es lo que se le pidio");
    FileRefusal {
        code: "io".to_owned(),
        message: "no se pudo completar la operación".to_owned(),
    }
}

impl Files for RemoteFiles {
    fn set_policy(&mut self, policy: AccessPolicy) -> Vec<HostEvent> {
        self.policy = policy.clone();
        // Sin agente no hay nada abierto, y al que llegue se le daran las nuevas.
        self.events(FilesAsk::Policy(policy), Vec::new())
            .unwrap_or_default()
    }

    fn list(&mut self, path: &str, offset: u64) -> Result<ControlResponse, FileRefusal> {
        let path = path.to_owned();
        self.response(FilesAsk::List { path, offset })
    }

    fn start_download(&mut self, path: &str) -> Result<(ControlResponse, Download), FileRefusal> {
        let accepted = self.response(FilesAsk::Download(path.to_owned()))?;
        let ControlResponse::TransferAccepted {
            transfer_id,
            size_bytes: Some(total_bytes),
        } = accepted
        else {
            return Err(nonsense());
        };
        let Some(link) = self.link.clone() else {
            return Err(nonsense());
        };
        let cancelled = Arc::new(AtomicBool::new(false));
        self.downloads
            .insert(transfer_id, (Arc::clone(&cancelled), total_bytes));
        let source = Box::new(RemoteSource { link, transfer_id });
        Ok((
            accepted,
            Download {
                transfer_id,
                total_bytes,
                source,
                cancelled,
            },
        ))
    }

    fn start_upload(&mut self, path: &str, size: u64) -> Result<ControlResponse, FileRefusal> {
        let path = path.to_owned();
        self.response(FilesAsk::Upload { path, size })
    }

    fn on_frame(&mut self, raw: &[u8]) -> Result<Option<HostEvent>, FileRefusal> {
        // Lo manda el dispositivo: uno demasiado grande no puede cortar el enlace.
        if raw.len() > MAX_FRAME_BYTES {
            return Err(FileError::MalformedFrame {
                reason: "trozo demasiado grande",
            }
            .into());
        }
        Ok(self.events(FilesAsk::Chunk, raw.to_vec())?.pop())
    }

    fn on_report(&mut self, report: &TransferReport) -> Option<HostEvent> {
        let told = self
            .events(FilesAsk::Report(report.clone()), Vec::new())
            .ok()
            .and_then(|mut events| events.pop());
        if told.is_some() {
            return told;
        }
        // Termino, y el agente que lo sabria ya no esta: lo cuenta el nucleo.
        let outcome = report.outcome.as_ref()?;
        let (_, total) = self.downloads.remove(&report.transfer_id)?;
        Some(HostEvent::TransferProgress {
            transfer_id: report.transfer_id,
            transferred_bytes: report.sent_bytes,
            total_bytes: Some(total),
            state: match outcome {
                TransferOutcome::Completed => TransferState::Completed,
                TransferOutcome::Cancelled => TransferState::Cancelled,
                TransferOutcome::Failed(_) => TransferState::Failed,
            },
        })
    }

    fn cancel(&mut self, transfer_id: TransferId) -> Result<HostEvent, FileRefusal> {
        self.events(FilesAsk::Cancel(transfer_id), Vec::new())?
            .pop()
            .ok_or_else(nonsense)
    }

    fn cancel_downloads(&mut self) -> Vec<HostEvent> {
        // Primero se deja de enviar: retirar un permiso no espera al agente.
        for (cancelled, _) in self.downloads.values() {
            cancelled.store(true, Ordering::Relaxed);
        }
        self.events(FilesAsk::CancelDownloads, Vec::new())
            .unwrap_or_default()
    }

    fn cancel_uploads(&mut self) -> Vec<HostEvent> {
        self.events(FilesAsk::CancelUploads, Vec::new())
            .unwrap_or_default()
    }

    fn active_count(&self) -> usize {
        self.active
    }

    fn end(&mut self) {
        for (_, (cancelled, _)) in self.downloads.drain() {
            cancelled.store(true, Ordering::Relaxed);
        }
        // A un agente que no abrio nada no hay nada que pedirle que cierre.
        if let Some(link) = self.link.take() {
            let _ = link.files.ask(FilesAsk::End, Vec::new());
        }
        self.active = 0;
    }
}

/// Una descarga que lee el agente.
struct RemoteSource {
    link: Arc<Link>,
    transfer_id: TransferId,
}

impl std::fmt::Debug for RemoteSource {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_tuple("RemoteSource")
            .field(&self.transfer_id)
            .finish()
    }
}

impl DownloadSource for RemoteSource {
    fn read_burst(&mut self, bytes: usize) -> Result<Burst, String> {
        let transfer = self.transfer_id;
        let answer = self
            .link
            .slow
            .ask(SlowAsk::Burst { transfer, bytes }, Vec::new());
        let (reply, data) = answer.ok_or_else(|| NOBODY.to_owned())?;
        let (sizes, bytes, last) = match reply {
            SlowReply::Burst { sizes, bytes, last } => (sizes, bytes, last),
            SlowReply::Failed(detail) => return Err(detail),
            SlowReply::Monitors(_) => return Err(nonsense().message),
        };
        let mut rest = data.as_slice();
        let mut frames = Vec::with_capacity(sizes.len());
        for size in sizes {
            let (frame, after) = rest
                .split_at_checked(size as usize)
                .ok_or_else(|| nonsense().message)?;
            frames.push(frame.to_vec());
            rest = after;
        }
        Ok(Burst {
            frames,
            bytes,
            last,
        })
    }
}
