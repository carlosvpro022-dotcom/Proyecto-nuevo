//! El lado del agente: cumple lo que se le pide con el escritorio en el que corre.

use std::collections::HashMap;
use std::future::Future;
use std::sync::{Arc, Mutex, PoisonError};
use std::time::{Duration, Instant};

use nexus_clipboard::{Clipboard, check_text};
use nexus_core::TransferId;
use nexus_core::protocol::control::ControlResponse;
use nexus_host_core::desktop::Desktop;
use nexus_host_core::files::{Download, FileRefusal, Files};
use nexus_host_core::screen::{ScreenCommand, ScreenOutput};
use nexus_host_core::sound::{self, SoundControl, SoundOutput};
use nexus_input::InputInjector;
use nexus_local_channel::{Channel, ChannelResult};
use nexus_power::PowerControl;
use tokio::runtime::Handle;
use tokio::task::JoinSet;

use crate::line::{Ended, answer};
use crate::wire::{
    AgentLanes, BURST_BYTES, FilesAnswer, FilesAsk, FilesReply, HandsAsk, HandsReply, ScreenAsk,
    ScreenTell, SlowAsk, SlowReply, SoundAsk, SoundTell, Stream,
};

/// Lo que se espera a que termine lo que estaba en marcha.
const FAREWELL: Duration = Duration::from_secs(3);

/// Descargas abiertas, que se leen por una via distinta de la que las abre.
type Downloads = Arc<Mutex<HashMap<TransferId, Download>>>;

/// Atiende al nucleo hasta que se vaya, y deja el escritorio como estaba: sin teclas
/// pulsadas, sin subidas a medias y sin capturar nada.
pub async fn serve(desktop: Arc<dyn Desktop>, lanes: AgentLanes) {
    let ended = Ended::new();
    // Tambien si alguien deja de esperar a esta funcion: los hilos no se enteran solos.
    let _end = EndOnDrop(ended.clone());
    let runtime = Handle::current();
    let downloads = Downloads::default();
    let AgentLanes {
        hands,
        files,
        slow,
        screen,
        sound,
    } = lanes;
    let mut tasks = JoinSet::new();

    // Las que contestan tienen su hilo: lo que hacen ocupa el hilo mientras dura.
    tasks.spawn_blocking({
        let (desktop, runtime, ended) = (Arc::clone(&desktop), runtime.clone(), ended.clone());
        move || {
            let mut worker = Hands::new(desktop.as_ref());
            answer(&runtime, hands, &ended, |ask, data| worker.work(ask, data));
            if let Err(error) = worker.injector.release_all() {
                tracing::warn!(%error, "no se pudo soltar lo que quedaba pulsado");
            }
            desktop.announce(None);
        }
    });
    tasks.spawn_blocking({
        let (desktop, runtime, ended) = (Arc::clone(&desktop), runtime.clone(), ended.clone());
        let downloads = Arc::clone(&downloads);
        move || {
            let mut open = desktop.files();
            answer(&runtime, files, &ended, |ask, data| {
                let answer = file_work(desktop.as_ref(), &mut open, &downloads, ask, data);
                let active = open.active_count();
                (FilesReply { active, answer }, Vec::new())
            });
            open.end();
        }
    });
    tasks.spawn_blocking({
        let (desktop, ended) = (Arc::clone(&desktop), ended.clone());
        move || {
            answer(&runtime, slow, &ended, |ask, _| match ask {
                SlowAsk::Monitors => (SlowReply::Monitors(desktop.monitors()), Vec::new()),
                SlowAsk::Burst { transfer, bytes } => burst(&downloads, transfer, bytes),
            });
        }
    });
    tasks.spawn(streaming(
        ended.clone(),
        screen_lane(Arc::clone(&desktop), screen),
    ));
    tasks.spawn(streaming(ended.clone(), sound_lane(desktop, sound)));

    let _ = tasks.join_next().await;
    ended.end();
    let rest = async { while tasks.join_next().await.is_some() {} };
    if tokio::time::timeout(FAREWELL, rest).await.is_err() {
        tracing::error!("algo del agente no termina");
    }
}

struct EndOnDrop(Ended);

impl Drop for EndOnDrop {
    fn drop(&mut self) {
        self.0.end();
    }
}

/// Las vias que envian sin parar acaban con el enlace, y el enlace con ellas.
async fn streaming(ended: Ended, lane: impl Future<Output = ChannelResult<()>>) {
    tokio::select! {
        () = ended.wait() => {}
        result = lane => {
            if let Err(error) = result {
                tracing::warn!(%error, "se corta el enlace con el servicio");
            }
        }
    }
    ended.end();
}

struct Hands<'a> {
    desktop: &'a dyn Desktop,
    injector: Box<dyn InputInjector + Send>,
    clipboard: Box<dyn Clipboard>,
    power: Box<dyn PowerControl>,
}

impl<'a> Hands<'a> {
    fn new(desktop: &'a dyn Desktop) -> Self {
        Self {
            desktop,
            injector: desktop.injector(),
            clipboard: desktop.clipboard(),
            power: desktop.power(),
        }
    }

    fn work(&mut self, ask: HandsAsk, data: &[u8]) -> (HandsReply, Vec<u8>) {
        let mut text = Vec::new();
        let clipboard = |error| HandsReply::Clipboard(error);
        let result = match ask {
            HandsAsk::Input(input) => self
                .injector
                .inject(&input)
                .map_err(|e| HandsReply::Input(e.into())),
            HandsAsk::Release => self
                .injector
                .release_all()
                .map_err(|e| HandsReply::Input(e.into())),
            HandsAsk::ClipboardRead => self
                .clipboard
                .read_text()
                // Aqui y no solo en el nucleo: uno demasiado largo no cabria en la via.
                .and_then(|read| check_text(&read).map(|()| text = read.into_bytes()))
                .map_err(|e| clipboard(e.into())),
            HandsAsk::ClipboardWrite => self
                .clipboard
                .write_text(&String::from_utf8_lossy(data))
                .map_err(|e| clipboard(e.into())),
            HandsAsk::ClipboardProbe => match self.clipboard.probe() {
                Ok(yes) => Err(HandsReply::HasText(yes)),
                Err(error) => Err(clipboard(error.into())),
            },
            HandsAsk::Power(action) => self
                .power
                .execute(action)
                .map_err(|e| HandsReply::Power(e.into())),
            HandsAsk::Announce(who) => {
                self.desktop.announce(who.as_deref());
                Ok(())
            }
        };
        (result.err().unwrap_or(HandsReply::Done), text)
    }
}

fn file_work(
    desktop: &dyn Desktop,
    files: &mut Box<dyn Files>,
    downloads: &Downloads,
    ask: FilesAsk,
    data: &[u8],
) -> FilesAnswer {
    let response = |response: ControlResponse| FilesAnswer::Response(Box::new(response));
    let result = match ask {
        FilesAsk::Open(policy) => {
            files.end();
            *files = desktop.files();
            Ok(FilesAnswer::Events(files.set_policy(policy)))
        }
        FilesAsk::Policy(policy) => Ok(FilesAnswer::Events(files.set_policy(policy))),
        FilesAsk::List { path, offset } => files.list(&path, offset).map(response),
        FilesAsk::Download(path) => files.start_download(&path).map(|(accepted, download)| {
            lock(downloads).insert(download.transfer_id, download);
            response(accepted)
        }),
        FilesAsk::Upload { path, size } => files.start_upload(&path, size).map(response),
        FilesAsk::Chunk => files
            .on_frame(data)
            .map(|event| FilesAnswer::Events(event.into_iter().collect())),
        FilesAsk::Report(report) => Ok(FilesAnswer::Events(
            files.on_report(&report).into_iter().collect(),
        )),
        FilesAsk::Cancel(transfer) => files
            .cancel(transfer)
            .map(|event| FilesAnswer::Events(vec![event])),
        FilesAsk::CancelDownloads => Ok(FilesAnswer::Events(files.cancel_downloads())),
        FilesAsk::CancelUploads => Ok(FilesAnswer::Events(files.cancel_uploads())),
        FilesAsk::End => {
            files.end();
            Ok(FilesAnswer::Events(Vec::new()))
        }
    };
    // Las canceladas ya no se van a leer: se cierra su archivo.
    lock(downloads).retain(|_, download| !is_cancelled(download));
    result.unwrap_or_else(|FileRefusal { code, message }| FilesAnswer::Refused { code, message })
}

fn lock(downloads: &Downloads) -> std::sync::MutexGuard<'_, HashMap<TransferId, Download>> {
    downloads.lock().unwrap_or_else(PoisonError::into_inner)
}

fn is_cancelled(download: &Download) -> bool {
    download
        .cancelled
        .load(std::sync::atomic::Ordering::Relaxed)
}

/// Lee una tanda. El cerrojo no se tiene mientras responde el disco.
fn burst(downloads: &Downloads, transfer: TransferId, bytes: usize) -> (SlowReply, Vec<u8>) {
    let failed = |detail: String| (SlowReply::Failed(detail), Vec::new());
    let taken = lock(downloads).remove(&transfer);
    let Some(mut download) = taken else {
        return failed("esa descarga no esta abierta".to_owned());
    };
    let read = match download.source.read_burst(bytes.min(BURST_BYTES)) {
        Ok(read) => read,
        Err(detail) => return failed(detail),
    };
    if !read.last && !is_cancelled(&download) {
        lock(downloads).insert(transfer, download);
    }
    (
        SlowReply::Burst {
            sizes: read.frames.iter().map(|f| f.len() as u32).collect(),
            bytes: read.bytes,
            last: read.last,
        },
        read.frames.concat(),
    )
}

async fn screen_lane(
    desktop: Arc<dyn Desktop>,
    mut channel: Channel<Stream, ScreenAsk, ScreenTell>,
) -> ChannelResult<()> {
    while let Some(ask) = channel.recv().await? {
        // Lo demas es para un envio que ya termino por su cuenta.
        let ScreenAsk::Start { monitor, profile } = ask else {
            continue;
        };
        let started = Instant::now();
        let (orders, inbox) = std::sync::mpsc::channel();
        let (outbox, mut frames) = tokio::sync::mpsc::channel(1);
        let desktop = Arc::clone(&desktop);
        let thread = tokio::task::spawn_blocking(move || {
            desktop.serve_screen(monitor, &profile, &inbox, &outbox);
        });
        // De uno en uno: lo que se acumulara aqui llegaria tarde.
        let mut waiting = false;
        loop {
            tokio::select! {
                ask = channel.recv() => {
                    let order = match ask? {
                        Some(ScreenAsk::Quality { profile, still_scale }) => {
                            ScreenCommand::Quality(profile, still_scale)
                        }
                        Some(ScreenAsk::Monitor(monitor)) => ScreenCommand::Monitor(monitor),
                        Some(ScreenAsk::Keyframe) => ScreenCommand::Keyframe,
                        Some(ScreenAsk::Taken) => {
                            waiting = false;
                            continue;
                        }
                        Some(ScreenAsk::Stop | ScreenAsk::Start { .. }) => break,
                        None => return Ok(()),
                    };
                    let _ = orders.send(order);
                }
                output = frames.recv(), if !waiting => {
                    let Some(output) = output else { break };
                    let (tell, data) = match output {
                        ScreenOutput::Frame { data, captured_at, keyframe } => {
                            waiting = true;
                            let at = captured_at.saturating_duration_since(started);
                            let at_us = at.as_micros() as u64;
                            (ScreenTell::Frame { at_us, keyframe }, data)
                        }
                        ScreenOutput::Refused { detail } => (ScreenTell::Refused(detail), Vec::new()),
                        ScreenOutput::Broken { detail } => (ScreenTell::Broken(detail), Vec::new()),
                    };
                    channel.send_with(&tell, &data).await?;
                }
            }
        }
        drop((orders, frames));
        if let Err(error) = thread.await {
            tracing::error!(%error, "fallo el hilo de la pantalla");
        }
        channel.send(&ScreenTell::Stopped).await?;
    }
    Ok(())
}

async fn sound_lane(
    desktop: Arc<dyn Desktop>,
    mut channel: Channel<Stream, SoundAsk, SoundTell>,
) -> ChannelResult<()> {
    while let Some(ask) = channel.recv().await? {
        let SoundAsk::Start(kbps) = ask else { continue };
        let control = SoundControl::at(kbps);
        let (outbox, mut packets) = tokio::sync::mpsc::channel(sound::QUEUE_DEPTH);
        let thread = tokio::task::spawn_blocking({
            let (desktop, control) = (Arc::clone(&desktop), Arc::clone(&control));
            move || desktop.serve_sound(&control, &outbox)
        });
        loop {
            tokio::select! {
                ask = channel.recv() => match ask? {
                    Some(SoundAsk::Rate(kbps)) => control.set_kbps(kbps),
                    Some(SoundAsk::Stop | SoundAsk::Start(_)) => break,
                    None => return Ok(()),
                },
                output = packets.recv() => {
                    let Some(output) = output else { break };
                    let (tell, data) = match output {
                        SoundOutput::Packet { data, skipped } => (SoundTell::Packet(skipped), data),
                        SoundOutput::Broken { detail } => (SoundTell::Broken(detail), Vec::new()),
                    };
                    channel.send_with(&tell, &data).await?;
                }
            }
        }
        control.stop();
        drop(packets);
        if let Err(error) = thread.await {
            tracing::error!(%error, "fallo el hilo del sonido");
        }
        channel.send(&SoundTell::Stopped).await?;
    }
    Ok(())
}
