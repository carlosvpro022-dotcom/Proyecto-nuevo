//! La conexion WebRTC entre los dos dispositivos.
//!
//! Aqui viaja la sesion de verdad: el escritorio, el teclado, el raton, el
//! audio y los archivos. El servidor de senalizacion solo sirvio para que los
//! dos extremos se encontrasen; **el contenido no pasa por el**, y cuando hace
//! falta un relay TURN, este reenvia paquetes ya cifrados por DTLS sin poder
//! leerlos.
//!
//! # Quien ofrece
//!
//! Ofrece el **host**. Es el extremo que tiene algo que transmitir (la
//! pantalla, y en la etapa 5 el audio), de modo que es el que crea los canales
//! de datos y la oferta. El controlador contesta.
//!
//! # Canales de datos
//!
//! - `control`: ordenes de sesion, portapapeles, seleccion de monitor.
//! - `input`: raton y teclado.
//!
//! Los dos van **ordenados y fiables**. Para el raton se podria ganar algo de
//! latencia renunciando al orden, pero una pulsacion de teclado perdida o dos
//! clics intercambiados son errores que el usuario nota y no puede deshacer, de
//! modo que no es un intercambio que convenga. Si en la etapa 5 el movimiento
//! del raton resulta ser el cuello de botella, se puede anadir un canal aparte
//! sin orden solo para las coordenadas.
//!
//! El canal de archivos llega en la etapa 5.
//!
//! # Atadura al canal cifrado
//!
//! Esta capa expone las huellas DTLS local y remota
//! ([`PeerSession::local_fingerprint`] y [`PeerSession::remote_fingerprint`])
//! precisamente para que la capa de sesion pueda firmarlas y comprobarlas con
//! `nexus_security::binding`. Sin ese paso, un servidor de senalizacion
//! comprometido podria sustituir una huella y colocarse en medio.

use std::collections::{HashMap, HashSet};
use std::sync::Arc;

use bytes::BytesMut;
use futures_util::FutureExt;
use nexus_security::DtlsFingerprint;
use std::time::{Duration, Instant};
use tokio::sync::{Mutex, Notify, mpsc};

use rtc::interceptor::{CongestionControlBuilder, Slot, TwccSenderBuilder};
use rtc::media::Sample;
use rtc::media_stream::MediaStreamTrack;
use rtc::rtcp::payload_feedbacks::picture_loss_indication::PictureLossIndication;
use rtc::rtp_transceiver::rtp_sender::{
    RTCRtpCodec, RTCRtpCodingParameters, RTCRtpEncodingParameters, RtpCodecKind,
};
use webrtc::data_channel::{DataChannel, DataChannelEvent, RTCDataChannelInit};
use webrtc::media_stream::track_local::TrackLocal;
use webrtc::media_stream::track_local::static_sample::TrackLocalStaticSample;
use webrtc::media_stream::track_remote::{TrackRemote, TrackRemoteEvent};
use webrtc::peer_connection::{
    MediaEngine, PeerConnection, PeerConnectionBuilder, PeerConnectionEventHandler,
    RTCConfiguration, RTCConfigurationBuilder, RTCIceCandidateInit, RTCIceGatheringState,
    RTCIceServer, RTCIceTransportPolicy, RTCPeerConnectionIceEvent, RTCPeerConnectionState,
    RTCSessionDescription, Registry, register_default_interceptors,
};

use crate::bandwidth::NetworkEstimator;
use crate::error::{TransportError, TransportResult};
use crate::feedback::{self, KeyframeRequests};
use crate::ice::{IceConfiguration, TransportPolicy};
use crate::outlet::{Outlet, Traffic};

/// Canal de ordenes de sesion.
pub const CONTROL_CHANNEL: &str = "control";
/// Canal de raton y teclado.
pub const INPUT_CHANNEL: &str = "input";
/// Canal de los movimientos del raton, y de nada mas.
///
/// No repite lo que se pierde ni guarda el orden: el siguiente movimiento ya trae la
/// posicion buena. Por [`INPUT_CHANNEL`], uno perdido deja esperando a todos los que
/// vienen detras y el cursor se atasca. Los botones y las teclas siguen yendo por alli.
pub const POINTER_CHANNEL: &str = "pointer";
/// Pista por la que viaja la pantalla del host.
///
/// El video no va por un canal de datos: va por una pista de medios, que es
/// lo que WebRTC tiene pensado para esto. La diferencia no es de forma. Una
/// pista trae de serie el troceado en paquetes RTP, las marcas de tiempo, el
/// aviso al emisor cuando se pierde algo y el control de congestion; por un
/// canal de datos todo eso habria que escribirlo, y escribirlo peor.
pub const SCREEN_TRACK: &str = "pantalla";

/// Canal de los bytes de los archivos.
///
/// Va aparte del de control por dos razones. Los bytes van en binario, sin
/// codificar en JSON, que inflaria el tamano un tercio. Y el canal es ordenado
/// y fiable: una descarga de dos gigas en el canal de control dejaria el raton
/// congelado detras de ella hasta terminar.
pub const FILES_CHANNEL: &str = "files";

/// Codec con el que se negocia la pantalla: H.264 de perfil base restringido.
///
/// Lo elige el otro extremo, no este. Un iPhone y un iPad decodifican este
/// perfil por hardware, que es la diferencia entre una hora de uso y media
/// hora de bateria.
///
/// **Restringido** (`42e01f`) y no base a secas (`42001f`): Safari en iPhone solo
/// admite el primero, y al ser la unica oferta rechazaba el video y con el la
/// sesion entera. Los demas navegadores admiten los dos. Los parametros son
/// exactamente los que la biblioteca registra para la carga 125, de modo que la
/// negociacion no tiene que inventar nada.
const VIDEO_MIME: &str = "video/H264";

/// Reloj de RTP para video, fijado por el estandar.
const VIDEO_CLOCK_RATE: u32 = 90_000;

/// Parametros del perfil base restringido, tal como los registra la biblioteca.
const VIDEO_FMTP: &str = "level-asymmetry-allowed=1;packetization-mode=1;profile-level-id=42e01f";

/// Tipo de carga que corresponde a esos parametros.
const VIDEO_PAYLOAD_TYPE: u8 = 125;

/// Pista por la que viaja el sonido del host.
pub const SOUND_TRACK: &str = "sonido";

/// Reloj de RTP para Opus, fijado por el estandar.
const SOUND_CLOCK_RATE: u32 = 48_000;

/// Tipo de carga con el que la biblioteca registra Opus.
pub(crate) const SOUND_PAYLOAD_TYPE: u8 = 111;

/// Bytes sin confirmar con los que una tanda se da por llegada: dos paquetes.
const DRAINED_BYTES: u32 = 2_400;

/// Lo que se espera a saber de una tanda.
const DRAINED_PATIENCE: Duration = Duration::from_secs(2);

/// Tope de bytes que un canal puede tener pendientes de salir.
///
/// La biblioteca viene con este limite en `usize::MAX`, es decir sin limite: el
/// envio nunca espera y lo que no quepa en la red se acumula en memoria. Con
/// ordenes pequenas no se nota, pero al enviar un archivo de varios gigas por
/// el canal se acumularia el archivo entero en la memoria del host.
///
/// Con un tope, `send` espera a que haya sitio en lugar de acumular, lo que
/// convierte la velocidad de la red en la velocidad a la que se lee del disco.
/// Cuatro mebibytes son muchos trozos de 64 KiB en vuelo: de sobra para llenar
/// un enlace rapido sin que la memoria dependa del tamano del archivo.
pub const SEND_BUFFER_LIMIT_BYTES: usize = 4 * 1024 * 1024;

/// Eventos que caben en la cola antes de que el consumidor los lea.
const EVENT_QUEUE_DEPTH: usize = 256;

/// Como se expone este extremo a la red.
///
/// Los valores por omision sirven para un equipo que sale a Internet por un
/// servidor propio con STUN y TURN. Hacen falta otros cuando el equipo esta en
/// casa, detras de un router, y se quiere alcanzar desde fuera abriendo un
/// puerto: ahi el puerto no puede ser al azar, y el equipo tiene que anunciar
/// su direccion publica en lugar de la privada.
#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub struct NetworkOptions {
    /// Puerto UDP local, o `0` para que lo elija el sistema.
    ///
    /// Un puerto al azar no se puede abrir en un router: no se sabe cual sera.
    /// Fijarlo es lo que permite el reenvio de puertos.
    ///
    /// Con un puerto fijo solo cabe una conexion a la vez, que es justo lo que
    /// el host admite de todos modos: un escritorio, una sesion.
    pub udp_port: u16,

    /// Direccion publica que anunciar ademas de las locales.
    ///
    /// Cuando el equipo esta detras de un router con el puerto abierto, la
    /// direccion que ve de si mismo es privada y no le sirve de nada al otro
    /// extremo. Declarando aqui la publica se anuncia la correcta sin
    /// necesidad de preguntarsela a un servidor STUN.
    ///
    /// Si la direccion cambia (una IP domestica cambia), hay que volver a
    /// abrir la conexion con la nueva.
    pub public_ip: Option<String>,

    /// Si el otro extremo esta en esta misma maquina.
    ///
    /// Solo entonces se admite una conexion que no podria llegar a otra red. Es
    /// la prueba que se hace en un PC antes de abrir ningun puerto.
    pub same_machine: bool,
}

impl NetworkOptions {
    /// Indica si hay algo que configurar mas alla de lo normal.
    #[must_use]
    pub const fn is_default(&self) -> bool {
        self.udp_port == 0 && self.public_ip.is_none() && !self.same_machine
    }

    /// Direccion de escucha que corresponde a estas opciones.
    #[must_use]
    pub fn bind_address(&self) -> String {
        format!("0.0.0.0:{}", self.udp_port)
    }
}

/// Averigua la direccion IP que hay que anunciar.
///
/// Admite tanto una IP como un nombre de dominio. Lo segundo es lo normal en
/// una casa: la IP que da el operador cambia, y lo que se mantiene es el nombre
/// de un DNS dinamico. Resolviendolo cada vez que se abre una sesion, un cambio
/// de IP se recoge solo en la siguiente conexion.
///
/// # Errors
///
/// [`TransportError::InvalidIceConfiguration`] si el nombre no resuelve a
/// ninguna direccion IPv4.
pub async fn resolve_public_ip(endpoint: &str) -> TransportResult<String> {
    let endpoint = endpoint.trim();
    if endpoint.is_empty() {
        return Err(TransportError::InvalidIceConfiguration(
            "la direccion publica esta vacia".to_owned(),
        ));
    }

    if let Ok(direccion) = endpoint.parse::<std::net::IpAddr>() {
        return Ok(direccion.to_string());
    }

    // El puerto da igual: solo se usa para poder resolver el nombre.
    let mut candidatos = tokio::net::lookup_host(format!("{endpoint}:443"))
        .await
        .map_err(|e| {
            TransportError::InvalidIceConfiguration(format!("no se pudo resolver {endpoint}: {e}"))
        })?;

    // Se busca IPv4 a proposito: es la que lleva el reenvio de puertos de un
    // router domestico. Una IPv6 no necesita reenvio y se descubre sola.
    candidatos
        .find_map(|socket| match socket.ip() {
            std::net::IpAddr::V4(v4) => Some(v4.to_string()),
            std::net::IpAddr::V6(_) => None,
        })
        .ok_or_else(|| {
            TransportError::InvalidIceConfiguration(format!(
                "{endpoint} no resuelve a ninguna direccion IPv4"
            ))
        })
}

/// El mismo candidato, visto desde fuera del router.
///
/// La biblioteca tiene un ajuste para esto (`with_nat_1to1_ips`), pero la
/// version que se usa lo guarda y no lo aplica: el otro extremo solo recibia
/// direcciones privadas y desde otra red no conectaba nunca. Lo comprueba
/// `scripts/verificar-dos-redes.sh`.
///
/// Se anade al candidato local, no lo sustituye: dentro de casa el camino corto
/// sigue siendo el primero que se prueba.
///
/// `None` si el candidato no es de una interfaz propia por UDP e IPv4, que es lo
/// que reenvia un router.
fn seen_from_outside(candidate: &str, public_ip: std::net::Ipv4Addr) -> Option<(u16, String)> {
    let mut fields: Vec<&str> = candidate.split_whitespace().collect();
    let [
        foundation,
        _,
        transport,
        priority,
        address,
        port,
        "typ",
        "host",
        ..,
    ] = fields[..]
    else {
        return None;
    };
    if !transport.eq_ignore_ascii_case("udp") || address.parse::<std::net::Ipv4Addr>().is_err() {
        return None;
    }
    let port = port.parse().ok()?;
    let foundation = format!("{foundation}9");
    let priority = priority
        .parse::<u32>()
        .ok()?
        .saturating_sub(1 << 8)
        .to_string();
    let public_ip = public_ip.to_string();
    fields[0] = &foundation;
    fields[3] = &priority;
    fields[4] = &public_ip;
    Some((port, fields.join(" ")))
}

/// Papel del extremo en la negociacion.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PeerRole {
    /// Crea los canales de datos y la oferta. Es el host.
    Offerer,
    /// Contesta a la oferta. Es el controlador.
    Answerer,
}

/// Estado del enlace cifrado entre los dos dispositivos.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum LinkPhase {
    /// Probando caminos.
    Connecting,
    /// Hay un camino y el canal cifrado esta en pie.
    Connected,
    /// Se perdio el camino; WebRTC sigue intentandolo.
    Disconnected,
    /// No hay forma de conectar.
    Failed,
    /// Cerrado.
    Closed,
}

/// Algo que ocurre en la conexion y que la capa de sesion tiene que atender.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum PeerEvent {
    /// Se descubrio un camino propio que hay que enviar al otro extremo.
    LocalCandidate {
        /// Candidato en formato SDP.
        candidate: String,
        /// Identificador del medio.
        sdp_mid: Option<String>,
    },
    /// Ya no habra mas candidatos propios.
    GatheringComplete,
    /// Cambio el estado del enlace.
    Phase(LinkPhase),
    /// Se abrio un canal de datos.
    ChannelOpen {
        /// Etiqueta del canal.
        label: String,
    },
    /// Se cerro un canal de datos.
    ChannelClosed {
        /// Etiqueta del canal.
        label: String,
    },
    /// Llegaron datos por un canal.
    Message {
        /// Etiqueta del canal.
        label: String,
        /// Contenido.
        data: Vec<u8>,
    },
    /// El otro extremo abrio una pista de medios.
    TrackOpen {
        /// Identificador de la pista.
        id: String,
    },
    /// El otro extremo perdio el hilo del video y pide un fotograma completo.
    KeyframeWanted,
    /// Lo que cabe ahora por la red.
    Bandwidth {
        /// Kilobits por segundo, o nada si la red aguanta y no hay que limitar.
        kbps: Option<u32>,
    },
    /// Llego un paquete de la pantalla.
    ///
    /// Es un paquete RTP, no un fotograma: un fotograma grande viaja troceado
    /// y hay que recomponerlo. Quien lo reciba junta los trozos siguiendo la
    /// marca `last` y las marcas de tiempo.
    ScreenPacket {
        /// Carga del paquete, sin la cabecera RTP.
        payload: Vec<u8>,
        /// Marca de tiempo RTP, la misma para todos los trozos de un fotograma.
        timestamp: u32,
        /// Si es el ultimo trozo de su fotograma.
        last: bool,
    },
    /// Llego un paquete de sonido, que es siempre uno entero de Opus.
    SoundPacket {
        /// El paquete.
        payload: Vec<u8>,
        /// Marca de tiempo RTP, en muestras a 48 kHz.
        timestamp: u32,
    },
}

type ChannelMap = Arc<Mutex<HashMap<String, Registered>>>;

/// Un canal abierto.
struct Registered {
    channel: Arc<dyn DataChannel>,
    /// Avisa cuando lo enviado ya ha llegado.
    drained: Arc<Notify>,
}

/// La pista de la pantalla que se recibe, en el extremo que mira.
type RemoteScreen = Arc<Mutex<Option<Arc<dyn TrackRemote>>>>;

/// Traduce la configuracion ICE propia a la de la biblioteca WebRTC.
///
/// Es una funcion aparte y pura para poder comprobar la traduccion sin abrir
/// ningun socket: es donde se decide si la conexion podra salir de la red local.
fn rtc_configuration(ice: &IceConfiguration) -> RTCConfiguration {
    RTCConfigurationBuilder::new()
        .with_ice_servers(rtc_ice_servers(ice))
        .with_ice_transport_policy(rtc_transport_policy(ice.policy))
        .build()
}

/// Traduce la lista de servidores ICE.
///
/// Esta separada de [`rtc_configuration`] porque `RTCConfiguration` no deja
/// leer sus campos: asi la traduccion, que es donde se decide si la conexion
/// podra salir de la red local, si se puede comprobar en una prueba.
fn rtc_ice_servers(ice: &IceConfiguration) -> Vec<RTCIceServer> {
    ice.servers
        .iter()
        .map(|server| RTCIceServer {
            urls: server.urls.clone(),
            // La biblioteca espera cadenas vacias, no opciones: un servidor
            // STUN no lleva credenciales.
            username: server.username.clone().unwrap_or_default(),
            credential: server.credential.clone().unwrap_or_default(),
        })
        .collect()
}

/// Traduce la politica de transporte.
const fn rtc_transport_policy(policy: TransportPolicy) -> RTCIceTransportPolicy {
    match policy {
        TransportPolicy::All => RTCIceTransportPolicy::All,
        TransportPolicy::RelayOnly => RTCIceTransportPolicy::Relay,
    }
}

/// Sortea el identificador de sincronizacion de esta sesion.
///
/// No es un secreto y no hace falta que lo sea: solo distingue este flujo de
/// otro que comparta la conexion. Se evita el cero, que el estandar reserva.
fn random_ssrc() -> u32 {
    use std::hash::{BuildHasher, Hasher};
    let mut hasher = std::collections::hash_map::RandomState::new().build_hasher();
    hasher.write_u64(
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map_or(0, |d| d.as_nanos() as u64),
    );
    (hasher.finish() as u32).max(1)
}

/// Construye la pista por la que saldra la pantalla.
///
/// El identificador de sincronizacion (`ssrc`) se sortea por sesion: es lo que
/// distingue este flujo de cualquier otro que comparta la conexion.
///
/// # Errors
///
/// [`TransportError::Peer`] si la biblioteca no puede preparar el troceado en
/// paquetes para este codec.
fn screen_track(ssrc: u32) -> TransportResult<TrackLocalStaticSample> {
    let codec = RTCRtpCodec {
        mime_type: VIDEO_MIME.to_owned(),
        clock_rate: VIDEO_CLOCK_RATE,
        channels: 0,
        sdp_fmtp_line: VIDEO_FMTP.to_owned(),
        rtcp_feedback: Vec::new(),
    };
    local_track("nexus", SCREEN_TRACK, RtpCodecKind::Video, codec, ssrc)
}

/// Construye la pista por la que saldra el sonido.
///
/// Va en su propio flujo: en el mismo que la pantalla, el navegador retrasaria la imagen
/// para que cuadraran, y aqui importa mas que el raton responda.
fn sound_track(ssrc: u32) -> TransportResult<TrackLocalStaticSample> {
    let codec = RTCRtpCodec {
        mime_type: "audio/opus".to_owned(),
        clock_rate: SOUND_CLOCK_RATE,
        channels: 2,
        sdp_fmtp_line: "minptime=10;useinbandfec=1".to_owned(),
        rtcp_feedback: Vec::new(),
    };
    local_track(SOUND_TRACK, SOUND_TRACK, RtpCodecKind::Audio, codec, ssrc)
}

fn local_track(
    stream: &str,
    id: &str,
    kind: RtpCodecKind,
    codec: RTCRtpCodec,
    ssrc: u32,
) -> TransportResult<TrackLocalStaticSample> {
    TrackLocalStaticSample::new(
        std::time::Instant::now(),
        MediaStreamTrack::new(
            stream.to_owned(),
            id.to_owned(),
            id.to_owned(),
            kind,
            vec![RTCRtpEncodingParameters {
                rtp_coding_parameters: RTCRtpCodingParameters {
                    ssrc: Some(ssrc),
                    ..Default::default()
                },
                codec,
                ..Default::default()
            }],
        ),
    )
    .map_err(|e| TransportError::Peer(e.to_string()))
}

/// Anade una pista propia a la conexion.
async fn publish(
    connection: &dyn PeerConnection,
    track: &Arc<TrackLocalStaticSample>,
) -> TransportResult<()> {
    connection
        .add_track(Arc::clone(track) as Arc<dyn TrackLocal>)
        .await
        .map(drop)
        .map_err(|e| TransportError::Peer(e.to_string()))
}

/// Reenvia los paquetes de una pista remota a la cola de eventos.
async fn forward_track(
    track: Arc<dyn TrackRemote>,
    kind: RtpCodecKind,
    events: mpsc::Sender<PeerEvent>,
) {
    let sound = kind == RtpCodecKind::Audio;
    while let Some(event) = track.poll().await {
        let reenviado = match event {
            TrackRemoteEvent::OnOpen(_) => PeerEvent::TrackOpen {
                id: if sound { SOUND_TRACK } else { SCREEN_TRACK }.to_owned(),
            },
            TrackRemoteEvent::OnRtpPacket(packet) if sound => PeerEvent::SoundPacket {
                payload: packet.payload.to_vec(),
                timestamp: packet.header.timestamp,
            },
            TrackRemoteEvent::OnRtpPacket(packet) => PeerEvent::ScreenPacket {
                payload: packet.payload.to_vec(),
                timestamp: packet.header.timestamp,
                last: packet.header.marker,
            },
            // El resto del ciclo de vida de la pista no cambia nada de lo que
            // este programa hace: la sesion la gobierna la conexion, no la
            // pista.
            _ => continue,
        };
        if events.send(reenviado).await.is_err() {
            return;
        }
    }
}

/// Canal ordenado y fiable, que es lo que quieren `control` e `input`.
fn reliable_channel() -> RTCDataChannelInit {
    RTCDataChannelInit {
        ordered: true,
        max_packet_life_time: None,
        max_retransmits: None,
        ..Default::default()
    }
}

/// Canal que no espera a nada. Ver [`POINTER_CHANNEL`].
fn lossy_channel() -> RTCDataChannelInit {
    RTCDataChannelInit {
        ordered: false,
        max_retransmits: Some(0),
        ..Default::default()
    }
}

/// Recibe los eventos de la biblioteca y los pasa a nuestra cola.
struct Bridge {
    events: mpsc::Sender<PeerEvent>,
    channels: ChannelMap,
    remote_screen: RemoteScreen,
    /// Direccion con la que se ve este equipo desde fuera, si la hay.
    public_ip: Option<std::net::Ipv4Addr>,
    /// Puertos ya anunciados con esa direccion.
    announced: Mutex<HashSet<u16>>,
}

#[async_trait::async_trait]
impl PeerConnectionEventHandler for Bridge {
    async fn on_ice_candidate(&self, event: RTCPeerConnectionIceEvent) {
        let Ok(init) = event.candidate.to_json() else {
            tracing::warn!("un candidato ICE propio no se pudo serializar");
            return;
        };
        let mut candidates = vec![init.candidate];
        if let Some(ip) = self.public_ip
            && let Some((port, line)) = seen_from_outside(&candidates[0], ip)
            // Con un puerto fijo, todas las interfaces se ven igual desde fuera.
            && self.announced.lock().await.insert(port)
        {
            candidates.push(line);
        }
        for candidate in candidates {
            let _ = self
                .events
                .send(PeerEvent::LocalCandidate {
                    candidate,
                    sdp_mid: init.sdp_mid.clone(),
                })
                .await;
        }
    }

    async fn on_ice_gathering_state_change(&self, state: RTCIceGatheringState) {
        if state == RTCIceGatheringState::Complete {
            let _ = self.events.send(PeerEvent::GatheringComplete).await;
        }
    }

    async fn on_connection_state_change(&self, state: RTCPeerConnectionState) {
        let phase = match state {
            RTCPeerConnectionState::Connected => LinkPhase::Connected,
            RTCPeerConnectionState::Disconnected => LinkPhase::Disconnected,
            RTCPeerConnectionState::Failed => LinkPhase::Failed,
            RTCPeerConnectionState::Closed => LinkPhase::Closed,
            _ => LinkPhase::Connecting,
        };
        let _ = self.events.send(PeerEvent::Phase(phase)).await;
    }

    async fn on_track(&self, track: Arc<dyn TrackRemote>) {
        let kind = track.kind().await;
        if kind == RtpCodecKind::Video {
            *self.remote_screen.lock().await = Some(Arc::clone(&track));
        }
        tokio::spawn(forward_track(track, kind, self.events.clone()));
    }

    async fn on_data_channel(&self, channel: Arc<dyn DataChannel>) {
        register_channel(&self.channels, &self.events, channel).await;
    }
}

/// Apunta el canal en el mapa y lanza la tarea que escucha sus eventos.
async fn register_channel(
    channels: &ChannelMap,
    events: &mpsc::Sender<PeerEvent>,
    channel: Arc<dyn DataChannel>,
) {
    let label = match channel.label().await {
        Ok(label) => label,
        Err(error) => {
            tracing::warn!("un canal de datos sin etiqueta legible: {error}");
            return;
        }
    };

    // Solo importa con los archivos. Si no se puede pedir, no se avisa y quien espera
    // se cansa: van mas despacio, pero llegan.
    if label == FILES_CHANNEL
        && let Err(error) = channel
            .set_buffered_amount_low_threshold(DRAINED_BYTES)
            .await
    {
        tracing::warn!("no se sabra cuando llegan los archivos: {error}");
    }
    let drained = Arc::new(Notify::new());
    channels.lock().await.insert(
        label.clone(),
        Registered {
            channel: Arc::clone(&channel),
            drained: Arc::clone(&drained),
        },
    );

    let events = events.clone();
    let channels = Arc::clone(channels);
    tokio::spawn(async move {
        while let Some(event) = channel.poll().await {
            let forwarded = match event {
                DataChannelEvent::OnOpen => PeerEvent::ChannelOpen {
                    label: label.clone(),
                },
                DataChannelEvent::OnClose => PeerEvent::ChannelClosed {
                    label: label.clone(),
                },
                DataChannelEvent::OnMessage(message) => PeerEvent::Message {
                    label: label.clone(),
                    data: message.data.to_vec(),
                },
                DataChannelEvent::OnBufferedAmountLow => {
                    drained.notify_one();
                    continue;
                }
                _ => continue,
            };

            let closing = matches!(forwarded, PeerEvent::ChannelClosed { .. });
            if events.send(forwarded).await.is_err() || closing {
                break;
            }
        }
        channels.lock().await.remove(&label);
    });
}

/// Una conexion WebRTC con el otro dispositivo.
pub struct PeerSession {
    connection: Arc<dyn PeerConnection>,
    channels: ChannelMap,
    /// Pista de la pantalla, cuando este extremo es el que la envia.
    screen: Option<Arc<ScreenSender>>,
    /// Pista del sonido, igual.
    sound: Option<Arc<SoundSender>>,
    /// Pista de la pantalla, cuando este extremo es el que la recibe.
    remote_screen: RemoteScreen,
    events: mpsc::Receiver<PeerEvent>,
}

/// La pista de la pantalla, lista para enviar fotogramas.
///
/// Esta aparte de [`PeerSession`] para poder clonarla a la tarea que captura:
/// enviar no necesita acceso exclusivo a la conexion, y leer eventos si.
pub struct ScreenSender {
    track: Arc<TrackLocalStaticSample>,
    ssrc: u32,
    reloj: Mutex<RelojRtp>,
    traffic: Arc<Traffic>,
}

/// Lleva la cuenta del reloj RTP a partir del instante de cada captura.
///
/// La cuenta es absoluta (desde el primer fotograma) y no una suma de
/// intervalos redondeados, que con las horas se iria desviando.
#[derive(Debug, Default)]
struct RelojRtp {
    /// Instante del primer fotograma y unidades de reloj ya consumidas.
    origen: Option<(Instant, u64)>,
}

impl RelojRtp {
    /// Cuanto tiene que avanzar el reloj antes de enviar lo capturado en `at`.
    fn avanzar(&mut self, at: Instant) -> u32 {
        let Some((origen, consumidas)) = self.origen.as_mut() else {
            self.origen = Some((at, 0));
            return 0;
        };
        let desde = at.saturating_duration_since(*origen).as_micros();
        let objetivo =
            u64::try_from(desde * u128::from(VIDEO_CLOCK_RATE) / 1_000_000).unwrap_or(u64::MAX);
        // Al menos una unidad: dos fotogramas con la misma marca serian, para
        // quien los recompone, trozos del mismo.
        let avance = objetivo.saturating_sub(*consumidas).max(1);
        *consumidas += avance;
        // El reloj RTP es de 32 bits y da la vuelta por diseno.
        (avance & u64::from(u32::MAX)) as u32
    }
}

impl std::fmt::Debug for ScreenSender {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("ScreenSender")
            .field("ssrc", &self.ssrc)
            .finish_non_exhaustive()
    }
}

impl ScreenSender {
    /// Envia un fotograma ya codificado.
    ///
    /// Si los anteriores no han terminado de salir, espera: es lo que hace que se
    /// capture menos cuando la red no da para mas.
    ///
    /// `data` es el flujo de bytes del codec, no paquetes: la biblioteca lo
    /// trocea en paquetes RTP del tamano que quepa en la red.
    ///
    /// `captured_at` es cuando se capturo, y de ahi sale su marca de tiempo.
    /// Tiene que ser el instante real y no un intervalo fijo: una pantalla
    /// quieta no produce fotogramas, y si el reloj no avanzara durante esa
    /// pausa, el otro extremo creeria que lo siguiente llega con segundos de
    /// retraso y agrandaria su cola para compensarlo, es decir, anadiria
    /// latencia sin motivo.
    ///
    /// # Errors
    ///
    /// [`TransportError::Peer`] si la conexion ya no admite envios.
    pub async fn send_frame(
        &self,
        data: &[u8],
        captured_at: Instant,
        keyframe: bool,
    ) -> TransportResult<()> {
        // Uno completo tira lo que este esperando: no hay a que esperar.
        if !keyframe {
            self.traffic.room().await;
        }
        // El cerrojo se mantiene durante el envio: la marca y los paquetes que
        // la llevan tienen que salir juntos y en orden.
        let mut reloj = self.reloj.lock().await;
        let avance = reloj.avanzar(captured_at);
        if avance > 0 {
            // Una muestra sin datos no produce paquetes: solo mueve el reloj.
            self.write(&[], captured_at, avance).await?;
        }
        self.traffic.sending();
        let enviado = self.write(data, captured_at, 0).await;
        if enviado.is_err() {
            self.traffic.not_sent();
        }
        enviado
    }

    async fn write(&self, data: &[u8], at: Instant, unidades: u32) -> TransportResult<()> {
        // Media unidad de mas, porque la biblioteca vuelve a convertir a
        // unidades truncando.
        let duration = if unidades == 0 {
            Duration::ZERO
        } else {
            Duration::from_secs_f64((f64::from(unidades) + 0.5) / f64::from(VIDEO_CLOCK_RATE))
        };
        self.track
            .write_sample(
                self.ssrc,
                VIDEO_PAYLOAD_TYPE,
                &Sample {
                    data: bytes::Bytes::copy_from_slice(data),
                    timestamp: at,
                    duration,
                    packet_timestamp: 0,
                    prev_dropped_packets: 0,
                    prev_padding_packets: 0,
                },
                &[],
            )
            .await
            .map_err(|e| TransportError::Peer(e.to_string()))
    }
}

/// La pista del sonido, lista para enviar paquetes de Opus.
pub struct SoundSender {
    track: Arc<TrackLocalStaticSample>,
    ssrc: u32,
}

impl std::fmt::Debug for SoundSender {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("SoundSender")
            .field("ssrc", &self.ssrc)
            .finish_non_exhaustive()
    }
}

impl SoundSender {
    /// Envia un paquete de Opus de `samples` muestras, tras `skipped` de silencio.
    ///
    /// # Errors
    ///
    /// [`TransportError::Peer`] si la conexion ya no admite envios.
    pub async fn send_packet(
        &self,
        data: &[u8],
        samples: u32,
        skipped: u32,
    ) -> TransportResult<()> {
        if skipped > 0 {
            // Una muestra sin datos no produce paquetes: solo mueve el reloj.
            self.write(&[], skipped).await?;
        }
        self.write(data, samples).await
    }

    async fn write(&self, data: &[u8], samples: u32) -> TransportResult<()> {
        self.track
            .write_sample(
                self.ssrc,
                SOUND_PAYLOAD_TYPE,
                &Sample {
                    data: bytes::Bytes::copy_from_slice(data),
                    timestamp: Instant::now(),
                    // Media muestra de mas, como en la pantalla: la biblioteca trunca.
                    duration: Duration::from_secs_f64(
                        (f64::from(samples) + 0.5) / f64::from(SOUND_CLOCK_RATE),
                    ),
                    packet_timestamp: 0,
                    prev_dropped_packets: 0,
                    prev_padding_packets: 0,
                },
                &[],
            )
            .await
            .map_err(|e| TransportError::Peer(e.to_string()))
    }
}

impl std::fmt::Debug for PeerSession {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("PeerSession").finish_non_exhaustive()
    }
}

/// Extremo de envio de una conexion, clonable y independiente del bucle de
/// eventos.
///
/// Se obtiene con [`PeerSession::sender`]. Enviar por un canal no necesita
/// acceso exclusivo a la conexion, asi que varias tareas pueden tener su propio
/// remitente: el bucle de control por un lado y el envio de archivos por otro.
#[derive(Clone)]
pub struct PeerSender {
    channels: ChannelMap,
}

impl std::fmt::Debug for PeerSender {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("PeerSender").finish_non_exhaustive()
    }
}

impl PeerSender {
    /// Envia datos por un canal.
    ///
    /// Espera si el canal ya tiene demasiados bytes pendientes de salir (ver
    /// [`SEND_BUFFER_LIMIT_BYTES`]). Esa espera es la que evita que un archivo
    /// grande se acumule en memoria: quien lee del disco avanza al ritmo al que
    /// la red es capaz de vaciar.
    ///
    /// # Errors
    ///
    /// - [`TransportError::ChannelUnavailable`] si el canal no esta abierto.
    /// - [`TransportError::Peer`] si el envio falla.
    pub async fn send(&self, label: &str, data: &[u8]) -> TransportResult<()> {
        let channel = self
            .channels
            .lock()
            .await
            .get(label)
            .map(|registered| Arc::clone(&registered.channel))
            .ok_or_else(|| TransportError::ChannelUnavailable(label.to_owned()))?;

        channel
            .send(BytesMut::from(data))
            .await
            .map_err(|e| TransportError::Peer(e.to_string()))
    }

    /// Envia una tanda por el canal de archivos y espera a que llegue.
    ///
    /// Se da por llegada cuando el otro extremo confirma todo menos el ultimo par de
    /// paquetes, cuya confirmacion puede retrasarse a proposito. Si no se sabe nada en
    /// [`DRAINED_PATIENCE`], se vuelve igualmente. Si el ultimo trozo cabe en ese par
    /// de paquetes, como el del final de un archivo, no se espera.
    ///
    /// # Errors
    ///
    /// Los de [`Self::send`].
    pub async fn deliver(&self, frames: &[Vec<u8>]) -> TransportResult<()> {
        let drained = self
            .channels
            .lock()
            .await
            .get(FILES_CHANNEL)
            .map(|registered| Arc::clone(&registered.drained))
            .ok_or_else(|| TransportError::ChannelUnavailable(FILES_CHANNEL.to_owned()))?;
        // Un aviso anterior no vale para esta. Si salta mientras se envia, tampoco es
        // el bueno: cada trozo vuelve a llenar la cola y habra otro.
        for frame in frames {
            let _ = drained.notified().now_or_never();
            self.send(FILES_CHANNEL, frame).await?;
        }
        if frames
            .last()
            .is_some_and(|last| last.len() > DRAINED_BYTES as usize)
        {
            let _ = tokio::time::timeout(DRAINED_PATIENCE, drained.notified()).await;
        }
        Ok(())
    }

    /// Indica si un canal esta registrado.
    pub async fn has_channel(&self, label: &str) -> bool {
        self.channels.lock().await.contains_key(label)
    }
}

impl PeerSession {
    /// Abre una conexion con la configuracion ICE recibida del servidor.
    ///
    /// La configuracion se valida antes de usarla: una sin STUN ni TURN solo
    /// funcionaria dentro de la misma red, que es exactamente el fallo que este
    /// proyecto no debe tener.
    ///
    /// # Errors
    ///
    /// - [`TransportError::InvalidIceConfiguration`] si la configuracion no
    ///   sirve para conectar.
    /// - [`TransportError::Peer`] si la pila WebRTC no arranca.
    pub async fn open(ice: &IceConfiguration, role: PeerRole) -> TransportResult<Self> {
        Self::open_with(ice, role, &NetworkOptions::default()).await
    }

    /// Abre la conexion indicando como se expone este extremo a la red.
    ///
    /// Es lo que hace falta cuando el equipo esta en casa detras de un router:
    /// un puerto fijo que se pueda abrir y la direccion publica que anunciar.
    ///
    /// # Errors
    ///
    /// Igual que [`Self::open`].
    pub async fn open_with(
        ice: &IceConfiguration,
        role: PeerRole,
        network: &NetworkOptions,
    ) -> TransportResult<Self> {
        // El futuro de la apertura mide unos 20 KB: la pila de WebRTC arrastra
        // el motor de medios, el registro de interceptores y la configuracion
        // completa. Se reserva en el monton una vez, al abrir, para que ese
        // tamano no se propague a quien llame desde un `select!` o lo meta en
        // una tarea.
        Box::pin(Self::open_inner(ice, role, network)).await
    }

    async fn open_inner(
        ice: &IceConfiguration,
        role: PeerRole,
        network: &NetworkOptions,
    ) -> TransportResult<Self> {
        ice.validate()?;

        // Aqui si se puede decidir: una conexion llega a otra red si hay
        // descubrimiento o retransmision, **o** si este equipo anuncia una
        // direccion publica propia porque tiene un puerto abierto. Sin
        // ninguna de las dos cosas solo funcionaria dentro de la misma red, y
        // eso es justo el fallo que este proyecto no debe tener.
        if !ice.supports_remote_networks() && network.public_ip.is_none() && !network.same_machine {
            return Err(TransportError::InvalidIceConfiguration(
                "sin servidores STUN o TURN, y sin una direccion publica propia, \
                 la conexion solo funcionaria dentro de la misma red"
                    .to_owned(),
            ));
        }

        let public_ip = network
            .public_ip
            .as_deref()
            .map(str::parse)
            .transpose()
            .map_err(|_| {
                TransportError::InvalidIceConfiguration(
                    "la direccion publica tiene que ser una IPv4".to_owned(),
                )
            })?;

        let (sender, events) = mpsc::channel(EVENT_QUEUE_DEPTH);
        let channels: ChannelMap = Arc::new(Mutex::new(HashMap::new()));
        let remote_screen = RemoteScreen::default();
        let bridge = Bridge {
            events: sender.clone(),
            channels: Arc::clone(&channels),
            remote_screen: Arc::clone(&remote_screen),
            public_ip,
            announced: Mutex::default(),
        };

        // El motor de medios no hace falta para los canales de datos, pero se
        // registra ya para que la etapa 5 pueda anadir video y audio sin tocar
        // esta funcion.
        let mut media_engine = MediaEngine::default();
        media_engine
            .register_default_codecs()
            .map_err(|e| TransportError::Peer(e.to_string()))?;
        let traffic = Arc::new(Traffic::default());
        let registry = register_default_interceptors(Registry::new(), &mut media_engine)
            .map_err(|e| TransportError::Peer(e.to_string()))?
            .with(
                Slot::from(feedback::SLOT),
                KeyframeRequests::new(sender.clone()),
            )
            .with(Slot::Pacer, Outlet::new(Arc::clone(&traffic)))
            // Numera lo que sale y recoge lo que el otro extremo cuenta de ello.
            .with(Slot::TwccSender, TwccSenderBuilder::new().build())
            .with(
                Slot::CongestionControl,
                CongestionControlBuilder::new(NetworkEstimator::new(
                    sender.clone(),
                    Arc::clone(&traffic),
                ))
                .build(),
            );

        let builder = PeerConnectionBuilder::new()
            .with_configuration(rtc_configuration(ice))
            .with_media_engine(media_engine)
            .with_interceptor_registry(registry)
            .with_handler(Arc::new(bridge))
            // Sin esto el envio no espera nunca y un archivo grande se
            // acumularia entero en memoria. Ver SEND_BUFFER_LIMIT_BYTES.
            .with_data_channel_send_buffer_limit(SEND_BUFFER_LIMIT_BYTES)
            // Escucha en todas las interfaces. El puerto es el que digan las
            // opciones: al azar si sale por un servidor propio, fijo si hay que
            // abrirlo en un router.
            .with_udp_addrs(vec![network.bind_address()]);

        let connection = Box::pin(builder.build())
            .await
            .map_err(|e| TransportError::Peer(e.to_string()))?;
        let connection: Arc<dyn PeerConnection> = Arc::new(connection);

        // La pista de la pantalla se declara al abrir, antes de la oferta:
        // despues ya no se puede anadir sin renegociar, y renegociar a mitad
        // de una sesion es una fuente de fallos que no hace falta tener.
        let mut screen = None;
        let mut sound = None;
        if role == PeerRole::Offerer {
            for (label, init) in [
                (CONTROL_CHANNEL, reliable_channel()),
                (INPUT_CHANNEL, reliable_channel()),
                (FILES_CHANNEL, reliable_channel()),
                (POINTER_CHANNEL, lossy_channel()),
            ] {
                let channel = connection
                    .create_data_channel(label, Some(init))
                    .await
                    .map_err(|e| TransportError::Peer(e.to_string()))?;
                register_channel(&channels, &sender, channel).await;
            }

            let ssrc = random_ssrc();
            let track = Arc::new(screen_track(ssrc)?);
            publish(connection.as_ref(), &track).await?;
            screen = Some(Arc::new(ScreenSender {
                track,
                ssrc,
                reloj: Mutex::new(RelojRtp::default()),
                traffic,
            }));

            let ssrc = random_ssrc();
            let track = Arc::new(sound_track(ssrc)?);
            publish(connection.as_ref(), &track).await?;
            sound = Some(Arc::new(SoundSender { track, ssrc }));
        }

        Ok(Self {
            connection,
            channels,
            screen,
            sound,
            remote_screen,
            events,
        })
    }

    /// Extremo por el que se envia el sonido, si este lado es el que lo envia.
    #[must_use]
    pub fn sound(&self) -> Option<Arc<SoundSender>> {
        self.sound.clone()
    }

    /// Extremo por el que se envia la pantalla, si este lado es el que la
    /// envia.
    ///
    /// Solo lo tiene quien abrio la conexion como [`PeerRole::Offerer`], que
    /// en este producto es siempre el host.
    #[must_use]
    pub fn screen(&self) -> Option<Arc<ScreenSender>> {
        self.screen.clone()
    }

    /// Pide un fotograma completo a quien envia la pantalla.
    ///
    /// Es lo que hace por su cuenta el decodificador de un navegador cuando
    /// pierde el hilo; un controlador que decodifique el mismo tiene que
    /// pedirlo.
    ///
    /// # Errors
    ///
    /// [`TransportError::Peer`] si no se esta recibiendo ninguna pantalla o si
    /// la conexion ya no admite envios.
    pub async fn request_keyframe(&self) -> TransportResult<()> {
        let pista = self
            .remote_screen
            .lock()
            .await
            .clone()
            .ok_or_else(|| TransportError::Peer("no se recibe ninguna pantalla".to_owned()))?;
        let peticiones = pista
            .ssrcs()
            .await
            .into_iter()
            .map(|media_ssrc| {
                Box::new(PictureLossIndication {
                    sender_ssrc: 0,
                    media_ssrc,
                }) as Box<dyn rtc::rtcp::Packet>
            })
            .collect();
        pista
            .write_rtcp(peticiones)
            .await
            .map_err(|e| TransportError::Peer(e.to_string()))
    }

    /// Crea la oferta y la fija como descripcion local.
    ///
    /// # Errors
    ///
    /// [`TransportError::Peer`] si la pila WebRTC falla.
    pub async fn create_offer(&self) -> TransportResult<String> {
        let offer = self
            .connection
            .create_offer(None)
            .await
            .map_err(|e| TransportError::Peer(e.to_string()))?;
        let sdp = offer.sdp.clone();
        self.connection
            .set_local_description(offer)
            .await
            .map_err(|e| TransportError::Peer(e.to_string()))?;
        Ok(sdp)
    }

    /// Acepta la oferta del otro extremo y devuelve la respuesta.
    ///
    /// # Errors
    ///
    /// [`TransportError::Peer`] si el SDP no es valido o la pila falla.
    pub async fn accept_offer(&self, sdp: &str) -> TransportResult<String> {
        let offer = RTCSessionDescription::offer(sdp.to_owned())
            .map_err(|e| TransportError::Peer(e.to_string()))?;
        self.connection
            .set_remote_description(offer)
            .await
            .map_err(|e| TransportError::Peer(e.to_string()))?;

        let answer = self
            .connection
            .create_answer(None)
            .await
            .map_err(|e| TransportError::Peer(e.to_string()))?;
        let sdp = answer.sdp.clone();
        self.connection
            .set_local_description(answer)
            .await
            .map_err(|e| TransportError::Peer(e.to_string()))?;
        Ok(sdp)
    }

    /// Aplica la respuesta del otro extremo.
    ///
    /// # Errors
    ///
    /// [`TransportError::Peer`] si el SDP no es valido o la pila falla.
    pub async fn accept_answer(&self, sdp: &str) -> TransportResult<()> {
        let answer = RTCSessionDescription::answer(sdp.to_owned())
            .map_err(|e| TransportError::Peer(e.to_string()))?;
        self.connection
            .set_remote_description(answer)
            .await
            .map_err(|e| TransportError::Peer(e.to_string()))
    }

    /// Anade un camino que descubrio el otro extremo.
    ///
    /// # Errors
    ///
    /// [`TransportError::Peer`] si el candidato no es valido.
    pub async fn add_remote_candidate(
        &self,
        candidate: String,
        sdp_mid: Option<String>,
    ) -> TransportResult<()> {
        self.connection
            .add_ice_candidate(RTCIceCandidateInit {
                candidate,
                sdp_mid,
                ..Default::default()
            })
            .await
            .map_err(|e| TransportError::Peer(e.to_string()))
    }

    /// Huella del certificado DTLS propio, leida de la descripcion local.
    ///
    /// # Errors
    ///
    /// [`TransportError::Peer`] si todavia no hay descripcion local, o
    /// [`TransportError::Security`] si la descripcion no declara una huella
    /// utilizable.
    pub async fn local_fingerprint(&self) -> TransportResult<DtlsFingerprint> {
        let description =
            self.connection.local_description().await.ok_or_else(|| {
                TransportError::Peer("todavia no hay descripcion local".to_owned())
            })?;
        DtlsFingerprint::from_sdp(&description.sdp)
            .map_err(|e| TransportError::Security(e.to_string()))
    }

    /// Huella del certificado DTLS del otro extremo.
    ///
    /// Es la que hay que comprobar contra la que el otro extremo firmo: si no
    /// coincide, alguien sustituyo la huella en la senalizacion.
    ///
    /// # Errors
    ///
    /// [`TransportError::Peer`] si todavia no hay descripcion remota, o
    /// [`TransportError::Security`] si la descripcion no declara una huella
    /// utilizable o declara varias distintas.
    pub async fn remote_fingerprint(&self) -> TransportResult<DtlsFingerprint> {
        let description =
            self.connection.remote_description().await.ok_or_else(|| {
                TransportError::Peer("todavia no hay descripcion remota".to_owned())
            })?;
        DtlsFingerprint::from_sdp(&description.sdp)
            .map_err(|e| TransportError::Security(e.to_string()))
    }

    /// Envia datos por un canal.
    ///
    /// # Errors
    ///
    /// - [`TransportError::ChannelUnavailable`] si el canal no esta abierto.
    /// - [`TransportError::Peer`] si el envio falla.
    pub async fn send(&self, label: &str, data: &[u8]) -> TransportResult<()> {
        self.sender().send(label, data).await
    }

    /// Devuelve un remitente independiente de esta conexion.
    ///
    /// Hace falta porque leer eventos necesita `&mut self` y enviar no: sin
    /// esto, una tarea que envie archivos y el bucle que atiende las ordenes no
    /// podrian tener la conexion a la vez.
    ///
    /// Y tienen que poder: enviar un archivo de dos gigas desde el mismo bucle
    /// que mueve el raton significa un raton congelado durante la descarga. El
    /// remitente se clona y se lleva a su propia tarea.
    #[must_use]
    pub fn sender(&self) -> PeerSender {
        PeerSender {
            channels: Arc::clone(&self.channels),
        }
    }

    /// Etiquetas de los canales de datos registrados.
    ///
    /// Registrado no es lo mismo que abierto: un canal aparece aqui en cuanto
    /// se crea, y queda utilizable cuando llega
    /// [`PeerEvent::ChannelOpen`]. Enviar antes de eso falla.
    pub async fn channel_labels(&self) -> Vec<String> {
        let mut labels: Vec<String> = self.channels.lock().await.keys().cloned().collect();
        labels.sort();
        labels
    }

    /// Espera el siguiente evento de la conexion.
    ///
    /// Devuelve `None` cuando la conexion se cerro y no habra mas eventos.
    pub async fn next_event(&mut self) -> Option<PeerEvent> {
        self.events.recv().await
    }

    /// Cierra la conexion.
    ///
    /// # Errors
    ///
    /// [`TransportError::Peer`] si la pila WebRTC falla al cerrar.
    pub async fn close(&self) -> TransportResult<()> {
        self.connection
            .close()
            .await
            .map_err(|e| TransportError::Peer(e.to_string()))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use nexus_core::Timestamp;
    use nexus_core::protocol::signaling::IceServer;

    fn stun() -> IceServer {
        IceServer {
            urls: vec!["stun:stun.nexus.example:3478".to_owned()],
            username: None,
            credential: None,
            expires_at: None,
        }
    }

    fn turn() -> IceServer {
        IceServer {
            urls: vec!["turn:turn.nexus.example:3478?transport=udp".to_owned()],
            username: Some("1730000000:nexus".to_owned()),
            credential: Some("credencial-temporal".to_owned()),
            expires_at: Some(Timestamp(1_730_000_000_000)),
        }
    }

    #[test]
    fn the_ice_servers_reach_the_webrtc_configuration() {
        // Si esta traduccion se perdiese, la conexion funcionaria en la red
        // local y fallaria desde Internet, que es el fallo mas dificil de ver.
        let servers = rtc_ice_servers(&IceConfiguration::new(vec![stun(), turn()]));
        assert_eq!(servers.len(), 2);
        assert_eq!(servers[0].urls, stun().urls);
        assert_eq!(servers[1].username, "1730000000:nexus");
        assert_eq!(servers[1].credential, "credencial-temporal");
    }

    #[test]
    fn a_stun_server_carries_empty_credentials() {
        let servers = rtc_ice_servers(&IceConfiguration::new(vec![stun()]));
        assert_eq!(servers[0].username, "");
        assert_eq!(servers[0].credential, "");
    }

    #[test]
    fn the_default_policy_allows_direct_connections() {
        assert_eq!(
            rtc_transport_policy(TransportPolicy::All),
            RTCIceTransportPolicy::All
        );
    }

    #[test]
    fn forcing_relay_reaches_the_webrtc_configuration() {
        assert_eq!(
            rtc_transport_policy(TransportPolicy::RelayOnly),
            RTCIceTransportPolicy::Relay
        );
    }

    #[test]
    fn the_configuration_is_built_without_panicking() {
        // `RTCConfiguration` no deja leer sus campos, asi que lo que se
        // comprueba aqui es solo que la construccion completa no falla.
        let _ = rtc_configuration(&IceConfiguration::new(vec![stun(), turn()]));
    }

    #[test]
    fn only_the_pointer_channel_may_lose_things() {
        let init = lossy_channel();
        assert!(!init.ordered, "uno que falta no puede parar a los demas");
        assert_eq!(init.max_retransmits, Some(0));
        assert_eq!(init.max_packet_life_time, None, "las dos cosas no caben");
    }

    #[test]
    fn the_data_channels_are_ordered_and_reliable() {
        let init = reliable_channel();
        assert!(init.ordered, "dos clics no pueden llegar al reves");
        assert_eq!(
            init.max_retransmits, None,
            "una pulsacion de teclado no puede perderse"
        );
        assert_eq!(init.max_packet_life_time, None);
    }

    #[test]
    fn por_omision_el_puerto_lo_elige_el_sistema() {
        let opciones = NetworkOptions::default();
        assert!(opciones.is_default());
        assert_eq!(opciones.bind_address(), "0.0.0.0:0");
        assert!(opciones.public_ip.is_none());
    }

    #[test]
    fn un_puerto_fijo_se_refleja_en_la_direccion_de_escucha() {
        // Es lo que permite abrirlo en el router: un puerto al azar no se
        // puede reenviar porque no se sabe cual sera.
        let opciones = NetworkOptions {
            udp_port: 51_820,
            ..NetworkOptions::default()
        };
        assert_eq!(opciones.bind_address(), "0.0.0.0:51820");
        assert!(!opciones.is_default());
    }

    #[test]
    fn declarar_una_ip_publica_no_es_la_configuracion_normal() {
        let opciones = NetworkOptions {
            public_ip: Some("198.51.100.7".to_owned()),
            ..NetworkOptions::default()
        };
        assert!(!opciones.is_default());
    }

    #[tokio::test]
    async fn una_conexion_con_puerto_fijo_escucha_donde_se_le_dice() {
        // Se abren dos a la vez con el mismo puerto: la segunda debe fallar.
        // No es un defecto, es la consecuencia de fijar el puerto, y conviene
        // que quede comprobada para que nadie la descubra en produccion.
        let opciones = NetworkOptions {
            udp_port: 45_671,
            ..NetworkOptions::default()
        };
        let primera = PeerSession::open_with(
            &IceConfiguration::new(vec![stun()]),
            PeerRole::Offerer,
            &opciones,
        )
        .await
        .expect("la primera deberia abrir");

        let segunda = PeerSession::open_with(
            &IceConfiguration::new(vec![stun()]),
            PeerRole::Offerer,
            &opciones,
        )
        .await;

        assert!(
            segunda.is_err(),
            "dos conexiones no pueden compartir un puerto fijo"
        );
        let _ = primera.close().await;
    }

    #[tokio::test]
    async fn una_ip_se_devuelve_tal_cual() {
        assert_eq!(
            resolve_public_ip("198.51.100.7").await.expect("vale"),
            "198.51.100.7"
        );
        assert_eq!(
            resolve_public_ip("  198.51.100.7  ").await.expect("vale"),
            "198.51.100.7"
        );
    }

    #[tokio::test]
    async fn un_nombre_se_resuelve() {
        // Es el caso de un DNS dinamico domestico, donde la IP cambia y el
        // nombre no.
        let resuelto = resolve_public_ip("localhost").await.expect("resuelve");
        assert_eq!(resuelto, "127.0.0.1");
    }

    #[tokio::test]
    async fn una_direccion_vacia_o_imposible_se_rechaza() {
        for malo in ["", "   "] {
            assert!(
                resolve_public_ip(malo).await.is_err(),
                "{malo:?} deberia rechazarse"
            );
        }
    }

    #[tokio::test]
    async fn an_unusable_ice_configuration_is_refused_before_opening_anything() {
        let local_only = IceServer {
            urls: vec!["udp:192.168.1.10:9000".to_owned()],
            username: None,
            credential: None,
            expires_at: None,
        };
        let error = PeerSession::open(
            &IceConfiguration {
                servers: vec![local_only],
                policy: TransportPolicy::RelayOnly,
            },
            PeerRole::Offerer,
        )
        .await
        .expect_err("una configuracion sin relay no debe abrir nada");
        assert!(
            matches!(error, TransportError::InvalidIceConfiguration(_)),
            "{error:?}"
        );
    }

    #[test]
    fn desde_fuera_solo_se_ve_lo_que_reenvia_el_router() {
        let ip = std::net::Ipv4Addr::new(198, 51, 100, 7);
        assert_eq!(
            seen_from_outside(
                "candidate:607854466 1 udp 2130706431 192.168.1.50 51820 typ host",
                ip
            ),
            Some((
                51_820,
                "candidate:6078544669 1 udp 2130706175 198.51.100.7 51820 typ host".to_owned()
            ))
        );
        for otro in [
            "candidate:1 1 udp 2130706431 fe80::1 51820 typ host",
            "candidate:1 1 tcp 2130706431 192.168.1.50 9 typ host tcptype active",
            "candidate:1 1 udp 1694498815 203.0.113.9 5000 typ srflx raddr 0.0.0.0 rport 0",
            "",
        ] {
            assert_eq!(seen_from_outside(otro, ip), None, "{otro}");
        }
    }

    #[tokio::test]
    async fn la_direccion_publica_se_anuncia_de_verdad_y_una_vez() {
        // Guardarla no basta: durante un tiempo se guardaba y no salia de aqui.
        let mut sesion = PeerSession::open_with(
            &IceConfiguration::new(vec![]),
            PeerRole::Offerer,
            &NetworkOptions {
                udp_port: 45_672,
                public_ip: Some("198.51.100.7".to_owned()),
                same_machine: false,
            },
        )
        .await
        .expect("abre");
        sesion.create_offer().await.expect("oferta");
        let mut publicos = Vec::new();
        while let Ok(Some(evento)) =
            tokio::time::timeout(std::time::Duration::from_secs(5), sesion.next_event()).await
        {
            match evento {
                PeerEvent::LocalCandidate { candidate, .. }
                    if candidate.contains(" 198.51.100.7 45672 ") =>
                {
                    publicos.push(candidate);
                }
                PeerEvent::GatheringComplete => break,
                _ => {}
            }
        }
        assert_eq!(publicos.len(), 1, "{publicos:?}");
        let _ = sesion.close().await;
    }

    #[tokio::test]
    async fn en_la_misma_maquina_no_hace_falta_llegar_a_otra_red() {
        let sesion = PeerSession::open_with(
            &IceConfiguration::new(vec![]),
            PeerRole::Offerer,
            &NetworkOptions {
                same_machine: true,
                ..NetworkOptions::default()
            },
        )
        .await
        .expect("deberia abrir");
        let _ = sesion.close().await;
    }

    #[tokio::test]
    async fn sin_servidores_ni_direccion_publica_se_rechaza() {
        let error = PeerSession::open(&IceConfiguration::new(vec![]), PeerRole::Offerer)
            .await
            .expect_err("eso solo funcionaria en la red local");
        match error {
            TransportError::InvalidIceConfiguration(detalle) => {
                assert!(detalle.contains("misma red"), "{detalle}");
            }
            otro => panic!("se esperaba un fallo de configuracion, llego {otro:?}"),
        }
    }

    #[tokio::test]
    async fn sin_servidores_pero_con_direccion_publica_si_vale() {
        // Es el montaje de quien aloja el servidor en su propio PC: no hay
        // STUN ni TURN, pero hay un puerto abierto que lleva hasta aqui.
        let sesion = PeerSession::open_with(
            &IceConfiguration::new(vec![]),
            PeerRole::Offerer,
            &NetworkOptions {
                public_ip: Some("198.51.100.7".to_owned()),
                ..NetworkOptions::default()
            },
        )
        .await
        .expect("deberia abrir");
        let _ = sesion.close().await;
    }
}

#[cfg(test)]
mod candidatos_de_navegador {
    use super::*;

    /// Candidatos tal como los produce Chromium, con sus extensiones.
    ///
    /// Los de la propia biblioteca no llevan `generation`, `ufrag` ni
    /// `network-cost`, asi que una prueba entre dos extremos de Rust nunca los
    /// ve.
    const DE_CHROMIUM: &str = "candidate:4139675215 1 udp 2113937151 192.0.2.2 38073 typ host \
         generation 0 ufrag LUXS network-cost 999";

    /// Y asi los produce cuando esconde la IP local detras de un nombre mDNS,
    /// que es lo que hacen por omision Chrome y Safari.
    const CON_MDNS: &str = "candidate:1269635024 1 udp 2113937151 \
         8a2e9139-f51c-41fd-9265-5ae07e1b8503.local 39184 typ host generation 0 ufrag 4oko \
         network-cost 999";

    fn opciones() -> NetworkOptions {
        NetworkOptions {
            public_ip: Some("127.0.0.1".to_owned()),
            ..NetworkOptions::default()
        }
    }

    fn ice() -> crate::ice::IceConfiguration {
        crate::ice::IceConfiguration::new(vec![nexus_core::protocol::signaling::IceServer {
            urls: vec!["stun:127.0.0.1:3478".to_owned()],
            username: None,
            credential: None,
            expires_at: None,
        }])
    }

    /// Dos extremos con la negociacion hecha, que es lo que hace falta para
    /// que un candidato se pueda anadir.
    async fn negociados() -> (PeerSession, PeerSession) {
        let ice = ice();
        let host = PeerSession::open_with(&ice, PeerRole::Offerer, &opciones())
            .await
            .expect("abre el host");
        let otro = PeerSession::open_with(&ice, PeerRole::Answerer, &opciones())
            .await
            .expect("abre el otro extremo");

        let oferta = host.create_offer().await.expect("crea la oferta");
        let respuesta = otro.accept_offer(&oferta).await.expect("contesta");
        host.accept_answer(&respuesta).await.expect("acepta");
        (host, otro)
    }

    #[tokio::test]
    async fn un_candidato_de_chromium_se_acepta() {
        let (host, otro) = negociados().await;
        let resultado = host
            .add_remote_candidate(DE_CHROMIUM.to_owned(), Some("0".to_owned()))
            .await;
        assert!(
            resultado.is_ok(),
            "el host tiene que aceptar un candidato de navegador: {resultado:?}"
        );
        let _ = host.close().await;
        let _ = otro.close().await;
    }

    #[tokio::test]
    async fn un_candidato_mdns_no_es_un_error() {
        // Chrome y Safari esconden la IP local detras de un nombre `.local`. El
        // host no lo resuelve, y no le hace falta: aprende la direccion real de
        // quien le llama en cuanto recibe su primer paquete. Lo que no puede
        // pasar es que lo tome por un fallo. Que con eso basta para conectar lo
        // comprueba `scripts/verificar-cliente-web.mjs` con un navegador.
        let (host, otro) = negociados().await;
        host.add_remote_candidate(CON_MDNS.to_owned(), Some("0".to_owned()))
            .await
            .expect("un nombre mDNS no es un error");
        let _ = host.close().await;
        let _ = otro.close().await;
    }
}

#[cfg(test)]
mod reloj {
    use super::*;

    #[test]
    fn una_pantalla_quieta_diez_segundos_avanza_diez_segundos() {
        let mut reloj = RelojRtp::default();
        let t0 = Instant::now();
        assert_eq!(reloj.avanzar(t0), 0);
        assert_eq!(reloj.avanzar(t0 + Duration::from_secs(10)), 900_000);
    }

    #[test]
    fn el_redondeo_no_se_acumula() {
        let mut reloj = RelojRtp::default();
        let t0 = Instant::now();
        let paso = Duration::from_nanos(16_666_667);
        let total: u64 = (0..3_600_u32)
            .map(|i| u64::from(reloj.avanzar(t0 + paso * i)))
            .sum();
        let esperado = u64::try_from((paso * 3_599).as_micros()).expect("cabe") * 9 / 100;
        assert!(total.abs_diff(esperado) <= 1, "{total} frente a {esperado}");
    }

    #[test]
    fn dos_fotogramas_nunca_comparten_marca() {
        let mut reloj = RelojRtp::default();
        let t0 = Instant::now();
        reloj.avanzar(t0);
        assert_eq!(reloj.avanzar(t0), 1, "ni aunque el instante sea el mismo");
    }

    #[tokio::test]
    async fn el_video_se_ofrece_en_el_perfil_que_admite_un_iphone() {
        // Safari en iPhone no admite `42001f`. Era lo unico que se ofrecia: el
        // telefono rechazaba el video y la sesion moria nada mas aceptarla.
        let sesion = PeerSession::open_with(
            &IceConfiguration::new(vec![]),
            PeerRole::Offerer,
            &NetworkOptions {
                same_machine: true,
                ..NetworkOptions::default()
            },
        )
        .await
        .expect("deberia abrir");
        let oferta = sesion.create_offer().await.expect("deberia ofrecer");
        let perfiles: Vec<_> = oferta
            .lines()
            .filter_map(|linea| linea.split("profile-level-id=").nth(1))
            .map(str::trim)
            .collect();
        assert_eq!(perfiles, ["42e01f"], "{oferta}");
        let _ = sesion.close().await;
    }
}
