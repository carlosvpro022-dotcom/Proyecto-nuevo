//! Lo que el nucleo y el agente se pueden decir, y nada mas.
//!
//! Dos listas por via: lo que pide el nucleo (`*Ask`) y lo que contesta el agente
//! (`*Reply` si es una respuesta, `*Tell` si va contando). Los datos en bruto van detras
//! del mensaje.

use nexus_clipboard::{ClipboardError, MAX_TEXT_BYTES};
use nexus_core::monitor::MonitorLayout;
use nexus_core::protocol::control::{ControlResponse, HostEvent, PowerAction};
use nexus_core::{QualityProfile, TransferId};
use nexus_file_transfer::AccessPolicy;
use nexus_host_core::files::TransferReport;
use nexus_input::{InputError, ResolvedInput};
use nexus_local_channel::Channel;
use nexus_power::PowerError;
use serde::{Deserialize, Serialize};
use tokio::io::{AsyncRead, AsyncWrite};

/// Lo que puede ocupar un mensaje, sin contar sus datos.
const MESSAGE_BYTES: u32 = 256 * 1024;
/// Lo que puede ocupar un trozo de una subida, con su cabecera.
const UPLOAD_BYTES: u32 = nexus_file_transfer::frame::MAX_FRAME_BYTES as u32;
/// Lo mas que se lee de un archivo de una vez.
pub const BURST_BYTES: usize = 1024 * 1024;
/// Lo que puede ocupar una tanda, con las cabeceras de sus trozos.
const SLOW_BYTES: u32 = 2 * BURST_BYTES as u32;
/// Lo que puede ocupar un fotograma.
const FRAME_BYTES: u32 = 16 * 1024 * 1024;
/// Lo que puede ocupar un paquete de sonido.
const PACKET_BYTES: u32 = 8 * 1024;

/// Por donde van los bytes de una via.
pub type Stream = Box<dyn Duplex>;

/// Algo por lo que se puede leer y escribir.
pub trait Duplex: AsyncRead + AsyncWrite + Send + Unpin {}
impl<T: AsyncRead + AsyncWrite + Send + Unpin> Duplex for T {}

/// Raton, teclado, portapapeles y bloqueo. Lo que tiene que ir siempre al momento.
#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub enum HandsAsk {
    /// Mover, pulsar o escribir.
    Input(ResolvedInput),
    /// Soltar todo lo que quedara pulsado.
    Release,
    /// Que texto hay copiado.
    ClipboardRead,
    /// Copiar el texto que va detras.
    ClipboardWrite,
    /// Si hay texto copiado, sin leerlo.
    ClipboardProbe,
    /// Bloquear el equipo.
    Power(PowerAction),
    /// Ensenar quien esta conectado, o que ya no hay nadie.
    Announce(Option<String>),
}

/// Respuesta a [`HandsAsk`].
#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub enum HandsReply {
    /// Hecho. Si se pidio leer, el texto va detras.
    Done,
    /// Si hay texto.
    HasText(bool),
    /// No se pudo mover o pulsar.
    Input(InputFault),
    /// No se pudo copiar o leer.
    Clipboard(ClipboardFault),
    /// No se pudo bloquear.
    Power(PowerFault),
}

/// Los archivos de una sesion.
#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub enum FilesAsk {
    /// Empezar de cero con estas carpetas.
    Open(AccessPolicy),
    /// Cambiar las carpetas sin empezar de cero.
    Policy(AccessPolicy),
    /// Una pagina de una carpeta.
    List {
        /// Que carpeta.
        path: String,
        /// Desde que entrada.
        offset: u64,
    },
    /// Abrir una descarga. Sus bytes se piden con [`SlowAsk::Burst`].
    Download(String),
    /// Abrir una subida.
    Upload {
        /// Donde.
        path: String,
        /// Cuanto ocupa.
        size: u64,
    },
    /// El trozo de una subida que va detras.
    Chunk,
    /// Lo que se lleva enviado de una descarga.
    Report(TransferReport),
    /// Cancelar una transferencia.
    Cancel(TransferId),
    /// Cancelar todas las descargas.
    CancelDownloads,
    /// Cancelar todas las subidas.
    CancelUploads,
    /// La sesion termino.
    End,
}

/// Respuesta a [`FilesAsk`].
#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct FilesReply {
    /// Transferencias que quedan en curso.
    pub active: usize,
    /// Lo que se contesta.
    pub answer: FilesAnswer,
}

/// Lo que se contesta a una operacion de archivos.
#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub enum FilesAnswer {
    /// Una respuesta para quien pregunto.
    Response(Box<ControlResponse>),
    /// Lo que hay que contar, si hay algo.
    Events(Vec<HostEvent>),
    /// No se hizo.
    Refused {
        /// Codigo estable.
        code: String,
        /// Texto que se puede ensenar.
        message: String,
    },
}

/// Lo que puede tardar y no debe hacer esperar a nadie.
#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub enum SlowAsk {
    /// Que monitores hay.
    Monitors,
    /// Leer mas de una descarga abierta.
    Burst {
        /// Cual.
        transfer: TransferId,
        /// Cuanto, como mucho.
        bytes: usize,
    },
}

/// Respuesta a [`SlowAsk`].
#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub enum SlowReply {
    /// Los monitores, o `None` si no se puede saber.
    Monitors(Option<MonitorLayout>),
    /// Los trozos que van detras, uno a continuacion de otro.
    Burst {
        /// Lo que ocupa cada uno.
        sizes: Vec<u32>,
        /// Bytes del archivo que llevan entre todos.
        bytes: usize,
        /// Si con esto termina el archivo.
        last: bool,
    },
    /// No se pudo leer.
    Failed(String),
}

/// Lo que se le pide a la pantalla.
#[derive(Debug, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub enum ScreenAsk {
    /// Empezar.
    Start {
        /// Que monitor.
        monitor: u8,
        /// Con que calidad.
        profile: QualityProfile,
    },
    /// Cambiar la calidad, y la escala para cuando nada se mueva.
    Quality {
        /// La calidad.
        profile: QualityProfile,
        /// La escala de lo quieto.
        still_scale: u8,
    },
    /// Cambiar de monitor.
    Monitor(u8),
    /// Un fotograma completo.
    Keyframe,
    /// El ultimo fotograma ya tiene sitio: puede venir otro.
    Taken,
    /// Parar. Se contesta con [`ScreenTell::Stopped`].
    Stop,
}

/// Lo que cuenta la pantalla.
#[derive(Debug, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub enum ScreenTell {
    /// El fotograma que va detras.
    Frame {
        /// Microsegundos desde que empezo a servirse.
        at_us: u64,
        /// Si es completo.
        keyframe: bool,
    },
    /// Una orden no se pudo aplicar.
    Refused(String),
    /// La captura se rompio.
    Broken(String),
    /// No llega nada mas hasta que se pida empezar otra vez.
    Stopped,
}

/// Lo que se le pide al sonido.
#[derive(Debug, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub enum SoundAsk {
    /// Empezar, a estos kilobits por segundo.
    Start(u32),
    /// Cambiar los kilobits por segundo.
    Rate(u32),
    /// Parar. Se contesta con [`SoundTell::Stopped`].
    Stop,
}

/// Lo que cuenta el sonido.
#[derive(Debug, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub enum SoundTell {
    /// El paquete que va detras, y las muestras de silencio que hubo antes.
    Packet(u32),
    /// No se pudo capturar.
    Broken(String),
    /// No llega nada mas hasta que se pida empezar otra vez.
    Stopped,
}

/// [`InputError`], para que cruce el canal.
#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub enum InputFault {
    /// [`InputError::InvalidEvent`].
    Invalid(String),
    /// [`InputError::UnknownMonitor`].
    Monitor(u8),
    /// [`InputError::UnmappedKey`].
    Unmapped(String),
    /// [`InputError::UnsupportedPlatform`].
    Unsupported,
    /// [`InputError::SystemRejected`].
    Rejected(String),
}

impl From<InputError> for InputFault {
    fn from(error: InputError) -> Self {
        match error {
            InputError::InvalidEvent(detail) => Self::Invalid(detail),
            InputError::UnknownMonitor { index } => Self::Monitor(index),
            InputError::UnmappedKey { code } => Self::Unmapped(code),
            InputError::UnsupportedPlatform { .. } => Self::Unsupported,
            InputError::SystemRejected(detail) => Self::Rejected(detail),
        }
    }
}

impl From<InputFault> for InputError {
    fn from(fault: InputFault) -> Self {
        match fault {
            InputFault::Invalid(detail) => Self::InvalidEvent(detail),
            InputFault::Monitor(index) => Self::UnknownMonitor { index },
            InputFault::Unmapped(code) => Self::UnmappedKey { code },
            InputFault::Unsupported => Self::UnsupportedPlatform {
                platform: std::env::consts::OS,
            },
            InputFault::Rejected(detail) => Self::SystemRejected(detail),
        }
    }
}

/// [`ClipboardError`], para que cruce el canal.
#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub enum ClipboardFault {
    /// [`ClipboardError::TooLarge`], con lo que ocupaba.
    TooLarge(usize),
    /// [`ClipboardError::InteriorNul`].
    InteriorNul,
    /// [`ClipboardError::Empty`].
    Empty,
    /// [`ClipboardError::Busy`].
    Busy,
    /// [`ClipboardError::UnsupportedPlatform`].
    Unsupported,
    /// [`ClipboardError::System`].
    System(String),
}

impl From<ClipboardError> for ClipboardFault {
    fn from(error: ClipboardError) -> Self {
        match error {
            ClipboardError::TooLarge { size_bytes, .. } => Self::TooLarge(size_bytes),
            ClipboardError::InteriorNul => Self::InteriorNul,
            ClipboardError::Empty => Self::Empty,
            ClipboardError::Busy => Self::Busy,
            ClipboardError::UnsupportedPlatform { .. } => Self::Unsupported,
            ClipboardError::System(detail) => Self::System(detail),
        }
    }
}

impl From<ClipboardFault> for ClipboardError {
    fn from(fault: ClipboardFault) -> Self {
        match fault {
            ClipboardFault::TooLarge(size_bytes) => Self::TooLarge {
                size_bytes,
                max_bytes: MAX_TEXT_BYTES,
            },
            ClipboardFault::InteriorNul => Self::InteriorNul,
            ClipboardFault::Empty => Self::Empty,
            ClipboardFault::Busy => Self::Busy,
            ClipboardFault::Unsupported => Self::UnsupportedPlatform {
                platform: std::env::consts::OS,
            },
            ClipboardFault::System(detail) => Self::System(detail),
        }
    }
}

/// [`PowerError`], para que cruce el canal.
#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub enum PowerFault {
    /// [`PowerError::UnsupportedPlatform`].
    Unsupported,
    /// [`PowerError::System`].
    System(String),
}

impl From<PowerError> for PowerFault {
    fn from(error: PowerError) -> Self {
        match error {
            PowerError::UnsupportedPlatform { .. } => Self::Unsupported,
            PowerError::System(detail) => Self::System(detail),
        }
    }
}

impl From<PowerFault> for PowerError {
    fn from(fault: PowerFault) -> Self {
        match fault {
            PowerFault::Unsupported => Self::UnsupportedPlatform {
                platform: std::env::consts::OS,
            },
            PowerFault::System(detail) => Self::System(detail),
        }
    }
}

macro_rules! lanes {
    ($(#[$doc:meta])* $name:ident: $($lane:ident $in:ident $out:ident $data:expr),* $(,)?) => {
        $(#[$doc])*
        pub struct $name {
            $(pub(crate) $lane: Channel<Stream, $in, $out>,)*
        }

        impl $name {
            /// Las cinco vias sobre estos cinco caminos, en el orden de [`LANES`].
            #[must_use]
            pub fn new(streams: [Stream; LANES.len()]) -> Self {
                let [$($lane),*] = streams;
                Self {
                    $($lane: Channel::new($lane, MESSAGE_BYTES).with_data($data),)*
                }
            }
        }
    };
}

/// Como se llama cada via.
pub const LANES: [&str; 5] = ["manos", "archivos", "despacio", "pantalla", "sonido"];

lanes! {
    /// Las cinco vias, del lado del agente.
    AgentLanes:
    hands HandsAsk HandsReply MAX_TEXT_BYTES as u32,
    files FilesAsk FilesReply UPLOAD_BYTES,
    slow SlowAsk SlowReply SLOW_BYTES,
    screen ScreenAsk ScreenTell FRAME_BYTES,
    sound SoundAsk SoundTell PACKET_BYTES,
}

lanes! {
    /// Las cinco vias, del lado del nucleo.
    CoreLanes:
    hands HandsReply HandsAsk MAX_TEXT_BYTES as u32,
    files FilesReply FilesAsk UPLOAD_BYTES,
    slow SlowReply SlowAsk SLOW_BYTES,
    screen ScreenTell ScreenAsk FRAME_BYTES,
    sound SoundTell SoundAsk PACKET_BYTES,
}
