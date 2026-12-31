//! El bucle que mantiene vivo el host.
//!
//! Esto es lo que convierte "los dos extremos saben conectarse" en "este PC
//! atiende sesiones": se conecta al servidor propio, se declara disponible,
//! decide que hacer con cada peticion, levanta la conexion cifrada, comprueba
//! quien hay al otro lado y sirve el canal de control hasta que la sesion
//! termina.
//!
//! El enlace con el servidor se recupera solo ([`crate::uplink`]) y una sesion
//! ya abierta no se entera de que se cayo.
//!
//! # Lo que no se hace hasta estar seguro de con quien se habla
//!
//! El orden importa y es deliberado:
//!
//! 1. Se decide la sesion contra el registro local ([`crate::admission`]).
//! 2. Se negocia WebRTC.
//! 3. Se comprueba la atadura de sesion contra la clave que el registro local
//!    tiene para ese dispositivo, **no** contra la que diga el servidor.
//! 4. Solo entonces se crea el manejador que puede mover el raton.
//!
//! Mientras el paso 3 no se cumple, lo que llegue por el canal de datos se
//! descarta y se cuenta. No es una comprobacion que se pueda olvidar: el
//! manejador no existe todavia.
//!
//! # Una sesion a la vez
//!
//! El servidor ya lo impone, pero aqui tambien: este es un escritorio, y dos
//! personas moviendo el mismo raton no es una funcion, es un fallo.

use std::sync::Arc;
use std::time::{Duration, Instant};

use nexus_clipboard::{Clipboard, default_clipboard};
use nexus_core::monitor::MonitorLayout;
use nexus_core::protocol::control::HostEvent;
use nexus_core::protocol::signaling::{ClientToServer, GuestList, PairingOutcome, ServerToClient};
use nexus_core::session::ReconnectPolicy;
use nexus_core::{
    CapabilitySet, CloseReason, DeviceId, DeviceInfo, PairingId, Permission, PermissionSet,
    QualityProfile, SessionId, Timestamp,
};
use nexus_file_transfer::{AccessPolicy, Frame, SharedRoot};
use nexus_input::InputInjector;
use nexus_security::registry::DeviceRecord;
use nexus_security::{AuthRole, BindingProof, DeviceIdentity, DevicePublicKey, SessionBinding};
use nexus_transport::peer::{
    CONTROL_CHANNEL, FILES_CHANNEL, INPUT_CHANNEL, LinkPhase, NetworkOptions, POINTER_CHANNEL,
    PeerEvent, PeerRole, PeerSender, PeerSession, ScreenSender, SoundSender, resolve_public_ip,
};
use nexus_transport::{IceConfiguration, TransportError};
use tokio::sync::{mpsc, watch};
use tokio::task::JoinSet;

use crate::adapt::Adaptation;
use crate::admission::{self, Decision};
use crate::confirmation::SharedConfirmations;
use crate::courier::Courier;
use crate::cut::SessionCut;
use crate::door::{ANSWER_TIMEOUT, Caller, SessionDoor};
use crate::files::{Download, TransferOutcome, TransferReport};
use crate::host::PairingAnswer;
use crate::screen::{CapturerSource, PlatformCapturers, ScreenCommand, ScreenOutput};
use crate::session::SessionHandler;
use crate::sound::{self, SoundControl, SoundOutput, SoundSource};
use crate::uplink::{News, Presentation, Uplink};

/// Datos con los que arranca el bucle.
#[derive(Debug, Clone)]
pub struct RuntimeConfig {
    /// URL del canal de senalizacion.
    pub url: String,
    /// Datos que este host declara.
    pub device: DeviceInfo,
    /// Testigo de alta, solo en la primera conexion a un servidor.
    pub enrollment_token: Option<String>,
    /// Monitores del equipo al arrancar, para resolver las coordenadas.
    ///
    /// Solo valen si no se puede saber los que hay en cada momento. Ver
    /// [`CapturerSource::monitors`].
    pub monitors: MonitorLayout,
    /// Puerto UDP fijo para la conexion cifrada, o `0` para uno automatico.
    ///
    /// Hace falta fijarlo cuando este equipo se alcanza desde fuera por un
    /// puerto abierto en el router: un puerto al azar no se puede reenviar.
    pub udp_port: u16,
    /// Direccion publica que anunciar: una IP o el nombre de un DNS dinamico.
    ///
    /// Se resuelve **al abrir cada sesion**, de modo que un cambio de IP
    /// domestica se recoge solo en la siguiente conexion.
    pub public_endpoint: Option<String>,
    /// Carpetas que este host comparte, y con que acceso.
    ///
    /// Vacio por omision: el permiso de archivos de un dispositivo no sirve de
    /// nada hasta que aqui haya una carpeta. Son dos concesiones separadas a
    /// proposito, y la de aqui la da el dueno del PC.
    pub shared_roots: Vec<SharedRoot>,
}

/// Acceso al registro local de dispositivos emparejados.
///
/// Es un rasgo para que el host lo respalde con `SQLite` y las pruebas con
/// memoria, sin que el bucle cambie.
pub trait DeviceLookup: Send + Sync {
    /// Busca un dispositivo emparejado.
    fn get(&self, device_id: DeviceId) -> Option<DeviceRecord>;

    /// Avisa cada vez que cambia el registro.
    ///
    /// Por omision no avisa nunca, que es lo correcto para un registro que no
    /// cambia.
    fn changes(&self) -> watch::Receiver<u64> {
        watch::Sender::new(0).subscribe()
    }

    /// A quien conoce este equipo, para decirselo al servidor.
    ///
    /// `None` es no decirselo: pasan todas las peticiones, y aqui se decide
    /// igual que siempre.
    fn guests(&self) -> Option<GuestList> {
        None
    }

    /// Las carpetas que se comparten ahora mismo.
    ///
    /// `None` es que este registro no lo sabe, y valen las de [`RuntimeConfig`].
    fn shared_roots(&self) -> Option<Vec<SharedRoot>> {
        None
    }
}

/// Quien contesta a un dispositivo que pide emparejarse.
///
/// Es un rasgo por lo mismo que [`DeviceLookup`]. Ninguna implementacion debe
/// autorizar por su cuenta: o lo sabe ya, o pregunta a una persona.
pub trait PairingDesk: Send + Sync {
    /// Atiende una peticion. No espera: si hay que preguntar, lo dice.
    fn request(
        &self,
        pairing_id: PairingId,
        controller: DeviceInfo,
        public_key_hex: &str,
    ) -> PairingAnswer;
}

/// Mostrador cerrado: no empareja a nadie.
#[derive(Debug, Clone, Copy)]
struct NoPairing;

impl PairingDesk for NoPairing {
    fn request(&self, _: PairingId, _: DeviceInfo, _: &str) -> PairingAnswer {
        PairingAnswer::Now(PairingOutcome::Refused {
            reason: "este equipo no admite dispositivos nuevos".to_owned(),
        })
    }
}

/// Respuesta a un emparejamiento, cuando la persona ya la dio.
///
/// Sin resultado cuando otra peticion del mismo dispositivo ocupo su sitio: a
/// esa se le contestara, y contestar tambien a esta la cerraria.
type PairingReply = (PairingId, DeviceId, Option<PairingOutcome>);

/// De donde sale el backend que mueve el raton de verdad.
///
/// En Windows es el que llama a `SendInput`; en una prueba, uno que anota.
pub trait InjectorSource: Send + Sync {
    /// Crea un backend para una sesion.
    fn create(&self) -> Box<dyn InputInjector + Send>;
}

/// De donde sale el portapapeles de cada sesion.
pub type ClipboardSource = fn() -> Box<dyn Clipboard>;

/// Lo que va ocurriendo, para la interfaz y el historial.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum RuntimeEvent {
    /// Conectado al servidor y disponible.
    Available {
        /// Servidores ICE recibidos.
        ice_servers: usize,
        /// Si entre ellos hay relay.
        has_relay: bool,
    },
    /// Se perdio el enlace con el servidor.
    LinkLost {
        /// Que paso, en lenguaje llano.
        detail: String,
        /// Cuanto se espera antes de reintentar.
        retry_in: Option<Duration>,
    },
    /// Se agotaron los reintentos.
    GaveUp {
        /// Intentos consumidos.
        attempts: u32,
    },
    /// Llego una peticion de sesion y se resolvio.
    SessionDecided {
        /// Quien la pidio.
        controller: DeviceId,
        /// Si se acepto.
        accepted: bool,
        /// Motivo, para el registro local.
        detail: String,
    },
    /// La sesion quedo establecida y autenticada.
    SessionStarted {
        /// Sesion.
        session_id: SessionId,
        /// Controlador.
        controller: DeviceId,
        /// Permisos efectivos.
        permissions: PermissionSet,
    },
    /// Cambiaron los permisos de la sesion en curso.
    PermissionsChanged {
        /// Sesion.
        session_id: SessionId,
        /// Permisos efectivos a partir de ahora.
        permissions: PermissionSet,
    },
    /// La sesion termino.
    SessionEnded {
        /// Sesion.
        session_id: SessionId,
        /// Quien la tenia.
        controller: DeviceId,
        /// Motivo, para el historial.
        reason: CloseReason,
        /// Explicacion en lenguaje llano.
        detail: &'static str,
        /// Ordenes aplicadas durante la sesion.
        applied: u64,
        /// Ordenes rechazadas durante la sesion.
        refused: u64,
    },
}

/// Como termino el bucle.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum RuntimeOutcome {
    /// Se pidio parar.
    Stopped,
    /// Se agotaron los reintentos de reconexion.
    GaveUp,
}

/// Tiempo maximo que se espera a que una sesion quede autenticada.
///
/// Si en ese tiempo no se ha comprobado la atadura, la sesion se cierra: un
/// extremo que no firma es un extremo con el que no hay que hablar.
pub const BINDING_TIMEOUT: Duration = Duration::from_secs(30);

/// Lo mas que se espera a cada paso al cerrar una sesion.
///
/// Un hilo de captura atascado o una red muerta no pueden dejar la sesion a
/// medio cerrar, con el equipo contando que sigue abierta.
const CLOSE_STEP: Duration = Duration::from_secs(2);

/// Lo mas que se retrasa un corte decidido aqui para explicarle el motivo al
/// otro extremo.
const GOODBYE_LIMIT: Duration = Duration::from_millis(200);

/// Lo que se le da a la despedida para salir a la red antes de cerrar.
const GOODBYE_FLUSH: Duration = Duration::from_millis(50);

/// Lo mas que se espera al dejar de atender con una sesion abierta.
const STOP_LIMIT: Duration = Duration::from_secs(8);

/// Informes de progreso que caben en la cola antes de empezar a perderlos.
///
/// Los intermedios se pueden perder sin consecuencia porque llevan el total
/// enviado y no el incremento: lo unico que se nota es que la barra avanza a
/// saltos. El informe final no se pierde nunca, porque ese si espera sitio.
const REPORT_QUEUE_DEPTH: usize = 64;

/// Fotogramas que caben en la cola entre la captura y el envio.
///
/// Corta a proposito: una cola de fotogramas es retraso acumulado, y en una
/// pantalla remota el retraso se nota mas que un tiron. Con dos, el hilo de
/// captura se para en cuanto el envio se atrasa, que es exactamente lo que
/// tiene que pasar; ninguno se tira, porque tirar uno estropearia los
/// siguientes.
const FRAME_QUEUE_DEPTH: usize = 2;

/// Como se reintenta la conexion con el servidor: sin rendirse nunca.
///
/// Un host al que se accede de viaje no puede dejar de intentarlo porque el
/// router estuvo un minuto apagado: no habria nadie delante para volver a
/// ponerlo en marcha. La espera crece hasta medio minuto, que no molesta al
/// servidor y recupera pronto.
const RECONNECT: ReconnectPolicy = ReconnectPolicy {
    max_attempts: u32::MAX,
    base_delay: Duration::from_millis(500),
    max_delay: Duration::from_secs(30),
};

/// El bucle del host.
pub struct HostRuntime {
    config: RuntimeConfig,
    identity: Arc<DeviceIdentity>,
    lookup: Arc<dyn DeviceLookup>,
    injectors: Arc<dyn InjectorSource>,
    events: mpsc::Sender<RuntimeEvent>,
    /// Puerta de confirmaciones compartida con el panel del host.
    ///
    /// Sin compartirla, una sesion podria pedir confirmacion para apagar y
    /// nadie tendria donde aprobarla.
    confirmations: SharedConfirmations,
    /// De donde sale el capturador de pantalla de cada sesion.
    capturers: Arc<dyn CapturerSource>,
    /// De donde sale el portapapeles de cada sesion.
    clipboards: ClipboardSource,
    /// De donde sale el sonido de cada sesion.
    sounds: SoundSource,
    /// Quien contesta a los dispositivos nuevos.
    desk: Arc<dyn PairingDesk>,
    /// El timbre: por donde una persona acepta una sesion en este PC.
    door: SessionDoor,
    /// Con lo que una persona corta la sesion en curso.
    cut: SessionCut,
    /// Emparejamientos que esperan a que la persona conteste.
    ///
    /// Vive fuera de la conexion y de la sesion porque las dos cosas pasan
    /// mientras se espera: se puede emparejar un iPad con el iPhone conectado.
    pairings: JoinSet<PairingReply>,
    /// Por donde se puede buscar camino, segun la ultima conexion al servidor.
    ice: Option<IceConfiguration>,
    /// Una sesion pedida mientras se servia otra a la que sustituye.
    siguiente: Option<Peticion>,
    /// A quien se le corto la sesion en este equipo sin que pudiera enterarse.
    ///
    /// Un dispositivo que pierde la red vuelve solo. Si entretanto una persona
    /// corto la sesion, su primera peticion no puede valer: la hace el
    /// dispositivo por su cuenta, y desharia lo que la persona decidio.
    cortada: Option<DeviceId>,
    /// Se pone a `true` al dejar de atender.
    ///
    /// La sesion en curso no se abandona sin mas: se entera por aqui y se
    /// cierra por el mismo camino que cualquier otra.
    stopping: watch::Sender<bool>,
}

impl std::fmt::Debug for HostRuntime {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("HostRuntime")
            .field("url", &self.config.url)
            .finish_non_exhaustive()
    }
}

impl HostRuntime {
    /// Crea el bucle.
    #[must_use]
    pub fn new(
        config: RuntimeConfig,
        identity: DeviceIdentity,
        lookup: Arc<dyn DeviceLookup>,
        injectors: Arc<dyn InjectorSource>,
        events: mpsc::Sender<RuntimeEvent>,
    ) -> Self {
        Self {
            config,
            identity: Arc::new(identity),
            lookup,
            injectors,
            events,
            confirmations: SharedConfirmations::new(),
            capturers: Arc::new(PlatformCapturers),
            clipboards: default_clipboard,
            sounds: nexus_audio::default_capturer,
            desk: Arc::new(NoPairing),
            door: SessionDoor::new(),
            cut: SessionCut::new(),
            pairings: JoinSet::new(),
            ice: None,
            siguiente: None,
            cortada: None,
            stopping: watch::Sender::new(false),
        }
    }

    /// Comparte la puerta de confirmaciones con el panel del host.
    #[must_use]
    pub fn with_confirmations(mut self, confirmations: SharedConfirmations) -> Self {
        self.confirmations = confirmations;
        self
    }

    /// Admite dispositivos nuevos a traves de este mostrador.
    #[must_use]
    pub fn with_pairing(mut self, desk: Arc<dyn PairingDesk>) -> Self {
        self.desk = desk;
        self
    }

    /// Comparte el timbre con el panel del host.
    ///
    /// Sin compartirlo, un dispositivo sin acceso desatendido llamaria y nadie
    /// podria abrirle.
    #[must_use]
    pub fn with_door(mut self, door: SessionDoor) -> Self {
        self.door = door;
        self
    }

    /// Comparte con el panel el corte de la sesion en curso.
    #[must_use]
    pub fn with_cut(mut self, cut: SessionCut) -> Self {
        self.cut = cut;
        self
    }

    /// Cambia de donde sale el capturador de pantalla.
    ///
    /// Por omision es el de la plataforma. Las pruebas de extremo a extremo
    /// ponen aqui un capturador sintetico, que no es captura real pero recorre
    /// el mismo camino: codificar, trocear en RTP y llegar al otro lado.
    #[must_use]
    pub fn with_capturers(mut self, capturers: Arc<dyn CapturerSource>) -> Self {
        self.capturers = capturers;
        self
    }

    /// Cambia de donde sale el portapapeles.
    ///
    /// Por omision es el del equipo. Las pruebas ponen uno en memoria, que ademas no
    /// pisa lo que la persona tenga copiado.
    #[must_use]
    pub fn with_clipboards(mut self, clipboards: ClipboardSource) -> Self {
        self.clipboards = clipboards;
        self
    }

    /// Cambia de donde sale el sonido. Por omision es el del equipo.
    #[must_use]
    pub fn with_sounds(mut self, sounds: SoundSource) -> Self {
        self.sounds = sounds;
        self
    }

    /// Atiende sesiones hasta que `shutdown` termine o se agoten los intentos.
    ///
    /// Si hay una sesion abierta al parar, se cierra en orden antes de volver.
    pub async fn run<F>(mut self, shutdown: F) -> RuntimeOutcome
    where
        F: std::future::Future<Output = ()> + Send,
    {
        tokio::pin!(shutdown);
        let stopping = self.stopping.clone();
        let mut sig = Uplink::new(
            Presentation {
                url: self.config.url.clone(),
                device: self.config.device.clone(),
                enrollment_token: self.config.enrollment_token.clone(),
                monitors: u8::try_from(self.config.monitors.0.len())
                    .unwrap_or(u8::MAX)
                    .max(1),
                identity: Arc::clone(&self.identity),
                lookup: Arc::clone(&self.lookup),
            },
            RECONNECT,
        );

        let atender = self.atender(&mut sig);
        tokio::pin!(atender);
        tokio::select! {
            () = &mut shutdown => {
                stopping.send_replace(true);
                if tokio::time::timeout(STOP_LIMIT, atender).await.is_err() {
                    tracing::error!("la sesion no termino de cerrarse a tiempo");
                }
                RuntimeOutcome::Stopped
            }
            fin = &mut atender => fin,
        }
    }

    /// Atiende lo que vaya llegando hasta que se pida parar.
    async fn atender(&mut self, sig: &mut Uplink) -> RuntimeOutcome {
        let mut parar = self.stopping.subscribe();
        loop {
            if let Some(peticion) = self.siguiente.take() {
                let quien = peticion.controller.id;
                if self.cortada.take_if(|cortada| *cortada == quien).is_some() {
                    let motivo =
                        "una persona corto la sesion en el PC; vuelva a conectar si hace falta";
                    self.reject(sig, peticion.session_id, quien, motivo).await;
                } else {
                    self.on_session_requested(sig, peticion).await;
                }
                continue;
            }
            let noticia = tokio::select! {
                biased;
                () = avisado(&mut parar) => return RuntimeOutcome::Stopped,
                noticia = sig.next() => noticia,
                Some(respuesta) = self.pairings.join_next() => {
                    answer_pairing(sig, respuesta).await;
                    continue;
                }
            };
            let mensaje = match self.anotar_enlace(noticia).await {
                Oido::Mensaje(mensaje) => *mensaje,
                Oido::Enlazado | Oido::SinEnlace => continue,
                Oido::Rendido { attempts } => {
                    self.emit(RuntimeEvent::GaveUp { attempts }).await;
                    return RuntimeOutcome::GaveUp;
                }
            };
            match mensaje {
                ServerToClient::SessionRequested {
                    session_id,
                    controller,
                    controller_capabilities,
                    requested_permissions,
                } => {
                    self.siguiente = Some(Peticion {
                        session_id,
                        controller,
                        capabilities: controller_capabilities,
                        permissions: requested_permissions,
                    });
                }
                ServerToClient::PairingRequested {
                    pairing_id,
                    controller,
                    public_key_hex,
                } => self.on_pairing_requested(pairing_id, controller, &public_key_hex),
                // Fuera de una sesion no hay nada que hacer con lo demas.
                ServerToClient::Error { code, message } => {
                    tracing::warn!(%code, %message, "el servidor devolvio un error");
                }
                otro => {
                    tracing::debug!("mensaje inesperado fuera de sesion: {otro:?}");
                }
            }
        }
    }

    /// Anota y cuenta lo que le pase al enlace con el servidor.
    ///
    /// Pasa por aqui se este haciendo lo que se este haciendo: el panel tiene
    /// que decir la verdad sobre el enlace tambien durante una sesion.
    async fn anotar_enlace(&mut self, noticia: News) -> Oido {
        match noticia {
            News::Message(mensaje) => Oido::Mensaje(mensaje),
            News::Up(ice) => {
                // Las respuestas pendientes eran para peticiones de la conexion
                // anterior, que el servidor ya olvido. Quien siga queriendo
                // entrar lo vuelve a pedir.
                self.pairings = JoinSet::new();
                self.emit(RuntimeEvent::Available {
                    ice_servers: ice.servers.len(),
                    has_relay: ice.has_relay(),
                })
                .await;
                self.ice = Some(ice);
                Oido::Enlazado
            }
            News::Down { detail, retry_in } => {
                self.emit(RuntimeEvent::LinkLost {
                    detail,
                    retry_in: Some(retry_in),
                })
                .await;
                Oido::SinEnlace
            }
            News::GaveUp { detail, attempts } => {
                self.emit(RuntimeEvent::LinkLost {
                    detail,
                    retry_in: None,
                })
                .await;
                Oido::Rendido { attempts }
            }
        }
    }

    /// Como se expone este equipo, con la direccion publica ya resuelta.
    ///
    /// Se resuelve en cada sesion y no una vez al arrancar: una IP domestica
    /// cambia, y lo que no cambia es el nombre del DNS dinamico.
    ///
    /// Con el servidor en este mismo PC y nada que lleve a otra red, solo puede
    /// llamar un navegador de este PC: es la prueba que se hace antes de abrir
    /// ningun puerto.
    async fn network(&self, ice: &IceConfiguration) -> Result<NetworkOptions, TransportError> {
        let public_ip = match &self.config.public_endpoint {
            Some(endpoint) => Some(resolve_public_ip(endpoint).await?),
            None => None,
        };
        // `ws://` solo se admite contra la propia maquina.
        let same_machine = self.config.url.starts_with("ws://")
            && public_ip.is_none()
            && !ice.supports_remote_networks();
        Ok(NetworkOptions {
            udp_port: self.config.udp_port,
            public_ip,
            same_machine,
        })
    }

    /// Un dispositivo nuevo pide permiso.
    ///
    /// No espera aqui: la persona puede tardar minutos, y mientras tanto hay
    /// que seguir atendiendo lo demas.
    fn on_pairing_requested(
        &mut self,
        pairing_id: PairingId,
        controller: DeviceInfo,
        public_key_hex: &str,
    ) {
        let controller_id = controller.id;
        let answer = self.desk.request(pairing_id, controller, public_key_hex);
        self.pairings.spawn(async move {
            let outcome = match answer {
                PairingAnswer::Now(outcome) => Some(outcome),
                PairingAnswer::Ask { answer, wait } => {
                    match tokio::time::timeout(wait, answer).await {
                        Ok(respuesta) => respuesta.ok(),
                        Err(_) => Some(PairingOutcome::Refused {
                            reason: "nadie contesto en el PC a tiempo".to_owned(),
                        }),
                    }
                }
            };
            (pairing_id, controller_id, outcome)
        });
    }

    /// Llama al timbre y espera a que una persona conteste.
    ///
    /// Mientras, la senalizacion se sigue atendiendo: si quien llama se va, la
    /// pregunta tiene que desaparecer de la pantalla.
    async fn ask_at_the_door(&mut self, sig: &mut Uplink, caller: Caller) -> Puerta {
        let session_id = caller.session_id;
        let mut respuesta = self.door.ring(caller);
        let limite = tokio::time::sleep(ANSWER_TIMEOUT);
        tokio::pin!(limite);
        let mut parar = self.stopping.subscribe();

        loop {
            tokio::select! {
                () = avisado(&mut parar) => {
                    return Puerta::Cerrada("el PC dejo de atender sesiones");
                }
                dicho = &mut respuesta => {
                    return if dicho.unwrap_or(false) {
                        Puerta::Abierta
                    } else {
                        Puerta::Cerrada("en el PC no se acepto la sesion")
                    };
                }
                () = &mut limite => {
                    return Puerta::Cerrada("nadie acepto la sesion en el PC a tiempo");
                }
                Some(respuesta) = self.pairings.join_next() => {
                    answer_pairing(sig, respuesta).await;
                }
                noticia = sig.next() => match self.anotar_enlace(noticia).await {
                    // Todavia no hay nada entre los dos equipos: sin servidor
                    // no queda por donde contestar.
                    Oido::Enlazado | Oido::SinEnlace | Oido::Rendido { .. } => {
                        return Puerta::SeFue("se perdio el enlace con el servidor");
                    }
                    Oido::Mensaje(mensaje) => match *mensaje {
                    ServerToClient::PeerGone { session_id: ida, .. } if ida == session_id => {
                        return Puerta::SeFue(
                            "el dispositivo se marcho antes de que nadie contestara",
                        );
                    }
                    ServerToClient::PairingRequested {
                        pairing_id,
                        controller,
                        public_key_hex,
                    } => self.on_pairing_requested(pairing_id, controller, &public_key_hex),
                    otro => tracing::debug!("mensaje no esperado en la puerta: {otro:?}"),
                    }
                },
            }
        }
    }

    /// Decide la peticion y, si procede, sirve la sesion.
    async fn on_session_requested(&mut self, sig: &mut Uplink, peticion: Peticion) {
        let Peticion {
            session_id,
            controller,
            capabilities: controller_capabilities,
            permissions: requested_permissions,
        } = peticion;
        // Antes de leer el registro, para que ningun cambio se cuele entre
        // decidir la sesion y empezar a vigilarla.
        let cambios = self.lookup.changes();
        let record = self.lookup.get(controller.id);
        let decision = admission::decide(
            record.as_ref(),
            &controller,
            &requested_permissions,
            &controller_capabilities,
            &admission::host_capabilities(),
        );

        let (permissions, capabilities, peer_key) = match decision {
            Decision::Accept {
                permissions,
                capabilities,
                peer_key,
            } => {
                self.emit(RuntimeEvent::SessionDecided {
                    controller: controller.id,
                    accepted: true,
                    detail: "acceso desatendido autorizado".to_owned(),
                })
                .await;
                (permissions, capabilities, *peer_key)
            }
            Decision::NeedsConfirmation {
                permissions,
                capabilities,
                peer_key,
            } => {
                let caller = Caller {
                    session_id,
                    device_id: controller.id,
                    name: record
                        .as_ref()
                        .map(|r| r.info.sanitized_name())
                        .unwrap_or_default(),
                    permissions: permissions.clone(),
                    expires_at: Timestamp::now().saturating_add(ANSWER_TIMEOUT),
                };
                match self.ask_at_the_door(sig, caller).await {
                    Puerta::Abierta => {}
                    Puerta::Cerrada(motivo) => {
                        self.reject(sig, session_id, controller.id, motivo).await;
                        return;
                    }
                    Puerta::SeFue(motivo) => {
                        self.anotar_rechazo(controller.id, motivo).await;
                        return;
                    }
                }
                // Ha pasado hasta un minuto: el registro pudo cambiar. Si se
                // toco cualquier cosa de este dispositivo, lo que se acepto ya
                // no es lo que se ensenaba.
                if self.lookup.get(controller.id) != record {
                    self.reject(
                        sig,
                        session_id,
                        controller.id,
                        "la autorizacion de este dispositivo cambio; vuelva a intentarlo",
                    )
                    .await;
                    return;
                }
                self.emit(RuntimeEvent::SessionDecided {
                    controller: controller.id,
                    accepted: true,
                    detail: "aceptada por una persona en el PC".to_owned(),
                })
                .await;
                (permissions, capabilities, *peer_key)
            }
            Decision::Reject { reason, detail } => {
                tracing::warn!(%detail, "sesion rechazada");
                self.reject(sig, session_id, controller.id, reason).await;
                return;
            }
        };

        // Si el enlace se cayera justo aqui, la sesion se abre y se cierra
        // enseguida por ese motivo: asi queda anotado lo que paso.
        let _ = sig
            .send(ClientToServer::AcceptSession {
                session_id,
                negotiated_capabilities: capabilities,
                effective_permissions: permissions.clone(),
            })
            .await;

        let trato = Trato {
            controller,
            capabilities: controller_capabilities,
            requested: requested_permissions,
            peer_key,
        };
        self.serve_session(sig, session_id, &trato, permissions, cambios)
            .await;
    }

    async fn reject(
        &mut self,
        sig: &mut Uplink,
        session_id: SessionId,
        controller: DeviceId,
        motivo: &str,
    ) {
        self.anotar_rechazo(controller, motivo).await;
        let _ = sig
            .send(ClientToServer::RejectSession {
                session_id,
                reason: motivo.to_owned(),
            })
            .await;
    }

    async fn anotar_rechazo(&self, controller: DeviceId, motivo: &str) {
        self.emit(RuntimeEvent::SessionDecided {
            controller,
            accepted: false,
            detail: motivo.to_owned(),
        })
        .await;
    }

    /// Sirve la sesion hasta que termina y la cierra entera, acabe como acabe.
    ///
    /// Hay un solo sitio de salida a proposito. Un fallo a mitad de la
    /// negociacion tiene que soltar lo mismo que un cierre normal: las teclas
    /// pulsadas, los archivos a medias, la captura, la conexion cifrada, la
    /// sesion del servidor y la linea del historial.
    async fn serve_session(
        &mut self,
        sig: &mut Uplink,
        session_id: SessionId,
        trato: &Trato,
        permissions: PermissionSet,
        cambios: watch::Receiver<u64>,
    ) {
        let mut viva = Viva {
            estado: SessionState::new(session_id, trato.controller.id, self.identity.device_id()),
            permissions,
            peer: None,
            handler: None,
            envios: JoinSet::new(),
            bombeo: None,
            sonido: None,
        };
        let mut parar = self.stopping.subscribe();
        // Se vigila desde fuera del bucle de la sesion: aunque ese bucle
        // estuviera esperando a una red atascada, retirar la autorizacion corta
        // en el acto.
        let retirada = retirada(Arc::clone(&self.lookup), trato, cambios.clone());

        let corte = self.cut.clone();
        let mut cortada = false;

        let resultado = tokio::select! {
            biased;
            () = avisado(&mut parar) => {
                Ok((CloseReason::HostPolicy, "este equipo dejo de atender sesiones"))
            }
            motivo = retirada => Ok(motivo),
            () = corte.requested(session_id) => {
                cortada = true;
                Ok((CloseReason::HostPolicy, "la corto una persona en este equipo"))
            }
            resultado = self.conducir(sig, &mut viva, trato, cambios) => resultado,
        };

        if cortada && !viva.estado.con_camino {
            self.cortada = Some(trato.controller.id);
        }

        let motivo = resultado.unwrap_or_else(|error| {
            tracing::error!(%error, "la sesion se cierra por un fallo");
            (CloseReason::InternalError, "fallo la conexion cifrada")
        });
        self.cerrar(sig, viva, motivo).await;
    }

    /// Suelta todo lo que tenia una sesion y lo anota.
    ///
    /// Ningun paso puede dejar sin hacer los siguientes, ni por fallar ni por
    /// tardar. Lo primero es siempre lo que toca este equipo.
    async fn cerrar(&self, sig: &mut Uplink, viva: Viva, motivo: Motivo) {
        let Viva {
            estado,
            peer,
            mut handler,
            mut envios,
            bombeo,
            sonido,
            ..
        } = viva;

        drop(sonido);
        cerrar_trabajos(handler.as_mut(), &mut envios, bombeo).await;
        let counts = recuento(handler.as_ref());
        // Solo se le explica a quien ya demostro quien es.
        let autenticado = handler.is_some();
        drop(handler);
        if autenticado
            && matches!(
                motivo.0,
                CloseReason::HostPolicy | CloseReason::DeviceRevoked
            )
            && let Some(peer) = &peer
        {
            despedir(peer, motivo.1).await;
        }

        // Si el enlace se cayo por el camino, el servidor ya olvido la sesion.
        if estado.en_el_servidor {
            let adios = sig.send(ClientToServer::Bye {
                session_id: estado.session_id,
            });
            let _ = tokio::time::timeout(CLOSE_STEP, adios).await;
        }
        if let Some(peer) = peer
            && tokio::time::timeout(CLOSE_STEP, peer.close())
                .await
                .is_err()
        {
            tracing::warn!("la conexion cifrada tardo demasiado en cerrarse");
        }

        self.end_session(
            estado.session_id,
            estado.controller,
            estado.dropped,
            counts,
            motivo,
        )
        .await;
    }

    /// Levanta la conexion cifrada y atiende la sesion hasta saber por que
    /// termina. No cierra nada: de eso se encarga [`Self::cerrar`].
    async fn conducir(
        &mut self,
        sig: &mut Uplink,
        viva: &mut Viva,
        trato: &Trato,
        mut cambios: watch::Receiver<u64>,
    ) -> Result<Motivo, TransportError> {
        let Viva {
            estado,
            permissions,
            peer,
            handler,
            envios,
            bombeo,
            sonido,
        } = viva;

        let ice = self.ice.clone().ok_or_else(|| {
            TransportError::Network("todavia no se ha hablado con el servidor".to_owned())
        })?;
        let red = self.network(&ice).await?;
        let abierta = PeerSession::open_with(&ice, PeerRole::Offerer, &red).await?;
        let peer = peer.insert(abierta);
        let sdp = peer.create_offer().await?;
        // Aqui y en adelante, un envio que falla no se mira: la caida del
        // enlace llega por `sig.next()`, y es alli donde se decide que hacer.
        let _ = sig
            .send(ClientToServer::Offer {
                session_id: estado.session_id,
                sdp,
            })
            .await;

        // Por aqui cuentan las tareas de envio lo que van sacando. Tiene cola
        // porque son varias y el bucle puede estar ocupado; si se llenara, el
        // informe se pierde y la barra de progreso se queda corta, que es un
        // precio aceptable por no frenar el envio.
        let (reportes, mut recibe_reportes) = mpsc::channel::<TransferReport>(REPORT_QUEUE_DEPTH);
        let limite = tokio::time::sleep(BINDING_TIMEOUT);
        tokio::pin!(limite);
        let (mut pantallas, _vigia) = vigilar_pantallas(&self.capturers);

        loop {
            tokio::select! {
                () = &mut limite, if handler.is_none() => {
                    return Ok((
                        CloseReason::AuthenticationFailed,
                        "el otro extremo no se autentico a tiempo",
                    ));
                }
                noticia = sig.next() => {
                    let autenticada = handler.is_some();
                    let fin = match self.anotar_enlace(noticia).await {
                        Oido::Mensaje(mensaje) => {
                            self.on_signaling(sig, peer, estado, *mensaje, trato, autenticada)
                                .await?
                        }
                        Oido::Enlazado => None,
                        Oido::SinEnlace | Oido::Rendido { .. } => {
                            estado.en_el_servidor = false;
                            (!autenticada).then_some((
                                CloseReason::NetworkLost,
                                "se perdio el enlace con el servidor antes de abrirse la sesion",
                            ))
                        }
                    };
                    if let Some(fin) = fin {
                        return Ok(fin);
                    }
                }
                evento = peer.next_event() => {
                    let Some(evento) = evento else {
                        return Ok((CloseReason::PeerClosed, "la conexion cifrada se cerro"));
                    };
                    if let Some(fin) = self.on_peer(sig, peer, estado, evento, handler).await {
                        return Ok(fin);
                    }
                }
                () = cambio(&mut cambios) => {
                    match vigentes(self.lookup.as_ref(), trato) {
                        Ok(nuevos) if nuevos == *permissions => {}
                        Ok(nuevos) => {
                            *permissions = nuevos;
                            self.cambiar_permisos(estado, permissions, peer, handler.as_mut())
                                .await;
                        }
                        Err(motivo) => return Ok(motivo),
                    }
                    self.cambiar_carpetas(peer, handler.as_mut()).await;
                }
                Some(respuesta) = self.pairings.join_next() => {
                    answer_pairing(sig, respuesta).await;
                }
                Some(monitores) = pantallas.recv() => {
                    cambiar_pantallas(peer, handler.as_mut(), permissions, monitores).await;
                }
                Some(reporte) = recibe_reportes.recv() => {
                    anunciar_progreso(peer, handler.as_mut(), &reporte).await;
                }
            }

            // Las descargas que el manejador acepto salen en su propia tarea:
            // enviar un archivo grande desde este bucle dejaria el raton
            // congelado hasta terminar.
            arrancar_descargas(peer, handler.as_mut(), &reportes, envios);

            if let Some(handler) = handler.as_ref() {
                self.emitir(handler, permissions, peer, estado, (bombeo, sonido));
            }

            // La atadura se comprueba en cuanto se tienen las dos piezas, y es
            // lo unico que da paso al manejador.
            if handler.is_none() {
                match self.autorizar(estado, &trato.peer_key, permissions).await {
                    Ok(nuevo) => *handler = nuevo,
                    Err(motivo) => return Ok(motivo),
                }
            }
        }
    }

    /// Comprueba la atadura y, si cuadra, monta lo que la sesion necesita.
    ///
    /// Devuelve `Ok(None)` mientras falte alguna de las dos piezas (la huella
    /// del canal cifrado y la firma del otro extremo). Devuelve `Err` cuando
    /// no cuadran: eso no es un retraso, es alguien en medio.
    ///
    /// Es el unico sitio donde nace el manejador, y por tanto el unico sitio
    /// desde el que se puede empezar a mover el raton. La pantalla necesita
    /// ademas que la sesion la pida, asi que arranca aparte, en el bucle.
    async fn autorizar(
        &self,
        estado: &SessionState,
        peer_key: &DevicePublicKey,
        permissions: &PermissionSet,
    ) -> Result<Option<SessionHandler>, Motivo> {
        let Some(verificada) = estado.verify(peer_key) else {
            return Ok(None);
        };
        if !verificada {
            return Err((
                CloseReason::AuthenticationFailed,
                "la atadura de sesion no cuadra: posible interceptacion",
            ));
        }

        let handler = SessionHandler::new(
            permissions.clone(),
            pantallas_de_ahora(&self.capturers)
                .await
                .unwrap_or_else(|| self.config.monitors.clone()),
            self.injectors.create(),
        )
        .with_shared_folders(self.carpetas())
        .with_confirmations(self.confirmations.clone())
        .with_clipboard((self.clipboards)());

        self.emit(RuntimeEvent::SessionStarted {
            session_id: estado.session_id,
            controller: estado.controller,
            permissions: permissions.clone(),
        })
        .await;

        Ok(Some(handler))
    }

    /// Lo que se comparte ahora mismo.
    fn carpetas(&self) -> AccessPolicy {
        AccessPolicy::new(
            self.lookup
                .shared_roots()
                .unwrap_or_else(|| self.config.shared_roots.clone()),
        )
    }

    /// Pone en vigor otras carpetas compartidas en la sesion en curso.
    async fn cambiar_carpetas(&self, peer: &PeerSession, handler: Option<&mut SessionHandler>) {
        let Some(handler) = handler else { return };
        match handler.set_shared_folders(self.carpetas()) {
            Ok(avisos) => {
                for aviso in avisos {
                    responder(peer, &aviso).await;
                }
            }
            Err(error) => tracing::error!(%error, "no se pudo avisar de lo que se corto"),
        }
    }

    /// Pone en vigor otros permisos en la sesion en curso y lo cuenta.
    async fn cambiar_permisos(
        &self,
        estado: &SessionState,
        permissions: &PermissionSet,
        peer: &PeerSession,
        handler: Option<&mut SessionHandler>,
    ) {
        // Sin manejador todavia no hay nada en marcha: nacera ya con estos.
        let Some(handler) = handler else { return };
        tracing::info!("cambian los permisos de la sesion en curso");
        match handler.set_permissions(permissions.clone()) {
            Ok(avisos) => {
                for aviso in avisos {
                    responder(peer, &aviso).await;
                }
            }
            Err(error) => tracing::error!(%error, "no se pudo avisar del cambio de permisos"),
        }
        self.emit(RuntimeEvent::PermissionsChanged {
            session_id: estado.session_id,
            permissions: permissions.clone(),
        })
        .await;
    }

    /// Pone al dia lo que sale hacia el otro extremo: la pantalla y el sonido.
    ///
    /// Arrancan cuando la sesion los pide, no antes. Y solo se pueden pedir por el
    /// canal de control, que solo se atiende con la atadura comprobada: por eso esto
    /// no es una segunda puerta, es la misma.
    fn emitir(
        &self,
        handler: &SessionHandler,
        permissions: &PermissionSet,
        peer: &PeerSession,
        estado: &mut SessionState,
        (bombeo, sonido): (&mut Option<Bombeo>, &mut Option<Altavoz>),
    ) {
        if bombeo.as_ref().is_none_or(Bombeo::terminado)
            && handler.screen_requests() > bombeo.as_ref().map_or(0, |b| b.peticiones)
        {
            *bombeo = self.start_screen(handler, permissions, peer);
        }
        let perdio_el_hilo = std::mem::take(&mut estado.keyframe_wanted);
        if let Some(bombeo) = bombeo {
            bombeo.sincronizar(handler, perdio_el_hilo, estado.red);
        }
        sincronizar_sonido(sonido, handler, peer, estado.red, self.sounds);
    }

    /// Pone en marcha el envio de la pantalla de una sesion ya autenticada.
    ///
    /// Devuelve `None` cuando no hay nada que enviar: el dispositivo no tiene
    /// permiso para ver la pantalla, no hay pista de video por la que enviarla,
    /// o el sistema no deja crear el hilo. En ninguno de los tres casos se
    /// corta la sesion: el teclado, el raton y las transferencias no dependen
    /// de esto.
    fn start_screen(
        &self,
        handler: &SessionHandler,
        permissions: &PermissionSet,
        peer: &PeerSession,
    ) -> Option<Bombeo> {
        if !permissions.has(Permission::ViewScreen) {
            tracing::info!("la sesion no puede ver la pantalla: no se captura nada");
            return None;
        }
        let Some(pista) = peer.screen() else {
            // Solo el que abre la conexion tiene pista, y en este producto el
            // que abre es siempre el host. Sin pista, capturar seria gastar
            // CPU para tirar el resultado.
            tracing::warn!("no hay pista de video: no se captura nada");
            return None;
        };

        let calidad = handler.quality();
        let visto = (calidad, monitor_de(handler), calidad.scale_percent);
        let (ordenes, recibe_ordenes) = std::sync::mpsc::channel();
        let (fotogramas, recibe_fotogramas) = mpsc::channel::<ScreenOutput>(FRAME_QUEUE_DEPTH);
        let fuente = Arc::clone(&self.capturers);
        let envia = fotogramas;
        let (perfil, (monitor, _), _) = visto;

        // El reenvio va en su propia tarea y no en el bucle de la sesion. Si
        // estuviera en el bucle, un envio lento por la pista de video dejaria
        // de atender la senalizacion, el teclado y las transferencias: la
        // pantalla no puede congelar el raton.
        let reenvio = tokio::spawn(reenviar_pantalla(peer.sender(), pista, recibe_fotogramas));

        // Un hilo propio y no el grupo de bloqueo de tokio: esto no es una
        // tarea que acabe, es un trabajo que dura toda la sesion y tendria
        // ocupado un hilo del grupo de todas formas.
        let hilo = std::thread::Builder::new()
            .name("nexus-pantalla".to_owned())
            .spawn(move || {
                crate::screen::serve(fuente.as_ref(), monitor, &perfil, &recibe_ordenes, &envia);
            });

        match hilo {
            Ok(hilo) => Some(Bombeo {
                ordenes,
                hilo,
                reenvio,
                peticiones: handler.screen_requests(),
                visto,
                adaptar: Adaptation::default(),
            }),
            Err(error) => {
                tracing::error!(%error, "no se pudo crear el hilo de captura");
                reenvio.abort();
                None
            }
        }
    }

    /// Un mensaje de senalizacion dentro de una sesion.
    async fn on_signaling(
        &mut self,
        sig: &mut Uplink,
        peer: &mut PeerSession,
        estado: &mut SessionState,
        mensaje: ServerToClient,
        trato: &Trato,
        autenticada: bool,
    ) -> Result<Option<Motivo>, TransportError> {
        let esta = estado.session_id;
        match mensaje {
            ServerToClient::Answer { session_id, sdp } if session_id == esta => {
                peer.accept_answer(&sdp).await?;
                estado.local = Some(peer.local_fingerprint().await?);
                estado.remote = Some(peer.remote_fingerprint().await?);
                if let Some(vista) = estado.binding() {
                    let prueba = vista.prove(&self.identity);
                    let _ = sig
                        .send(ClientToServer::PeerAuth {
                            session_id: esta,
                            fingerprint: prueba.fingerprint,
                            signature_hex: prueba.signature_hex,
                        })
                        .await;
                }
            }
            ServerToClient::IceCandidate {
                session_id,
                candidate,
                sdp_mid,
            } if session_id == esta => {
                // Un camino que no se puede anadir **no** tumba la sesion. El
                // otro extremo puede mandar caminos antes de que su respuesta
                // llegue —los navegadores lo hacen— y entonces aqui todavia no
                // hay descripcion remota. Propagar ese error cerraba la
                // conexion con el servidor y obligaba a reconectar, por un
                // mensaje que solo habia que ignorar.
                if let Err(error) = peer.add_remote_candidate(candidate, sdp_mid).await {
                    tracing::debug!(%error, "camino descartado");
                }
            }
            ServerToClient::PeerAuth {
                session_id,
                device_id,
                fingerprint,
                signature_hex,
            } if session_id == esta => {
                estado.proof = Some(BindingProof {
                    device_id,
                    fingerprint,
                    signature_hex,
                });
            }
            ServerToClient::PeerGone {
                session_id,
                link_lost,
            } if session_id == esta => {
                estado.en_el_servidor = false;
                if link_lost && autenticada {
                    // Perdio al servidor, no a este equipo. Si ademas se
                    // hubiera ido, la conexion cifrada lo dira.
                    tracing::info!("el otro extremo perdio el enlace; la sesion sigue");
                } else {
                    return Ok(Some((
                        CloseReason::PeerClosed,
                        "el otro extremo se desconecto",
                    )));
                }
            }
            ServerToClient::SessionRequested {
                session_id,
                controller,
                controller_capabilities,
                requested_permissions,
            } => {
                // El servidor da por libre este equipo en cuanto se corta
                // cualquiera de los dos enlaces, aunque la sesion siga.
                if controller.id != trato.controller.id {
                    self.reject(
                        sig,
                        session_id,
                        controller.id,
                        "este equipo ya esta atendiendo otra sesion",
                    )
                    .await;
                    return Ok(None);
                }
                // El mismo dispositivo que vuelve: perdio la anterior, o ya no
                // la quiere. Hacerle esperar a que caduque seria dejarlo fuera
                // de su propio equipo.
                self.siguiente = Some(Peticion {
                    session_id,
                    controller,
                    capabilities: controller_capabilities,
                    permissions: requested_permissions,
                });
                return Ok(Some((
                    CloseReason::PeerClosed,
                    "el mismo dispositivo abrio otra sesion",
                )));
            }
            ServerToClient::PairingRequested {
                pairing_id,
                controller,
                public_key_hex,
            } => self.on_pairing_requested(pairing_id, controller, &public_key_hex),
            otro => tracing::debug!("mensaje no esperado en sesion: {otro:?}"),
        }
        Ok(None)
    }

    /// Un evento de la conexion cifrada.
    async fn on_peer(
        &mut self,
        sig: &mut Uplink,
        peer: &PeerSession,
        estado: &mut SessionState,
        evento: PeerEvent,
        handler: &mut Option<SessionHandler>,
    ) -> Option<Motivo> {
        match evento {
            PeerEvent::LocalCandidate { candidate, sdp_mid } if estado.en_el_servidor => {
                let _ = sig
                    .send(ClientToServer::IceCandidate {
                        session_id: estado.session_id,
                        candidate,
                        sdp_mid,
                    })
                    .await;
            }
            PeerEvent::Message { label, data } => {
                let Some(handler) = handler.as_mut() else {
                    // Todavia no se sabe quien hay al otro lado. Nada de lo que
                    // llegue puede tocar este equipo.
                    estado.dropped = estado.dropped.saturating_add(1);
                    tracing::warn!(
                        canal = %label,
                        "mensaje descartado: la sesion aun no esta autenticada"
                    );
                    return None;
                };

                // El canal de archivos lleva binario, no texto: se atiende
                // antes de intentar interpretarlo como UTF-8.
                if label == FILES_CHANNEL {
                    match handler.handle_file_frame(&data) {
                        Ok(Some(respuesta)) => {
                            responder(peer, &respuesta).await;
                        }
                        Ok(None) => {}
                        Err(error) => {
                            tracing::error!(%error, "fallo al atender un marco de archivo");
                        }
                    }
                    return None;
                }

                if ![INPUT_CHANNEL, CONTROL_CHANNEL, POINTER_CHANNEL].contains(&label.as_str()) {
                    tracing::warn!(canal = %label, "canal desconocido");
                    return None;
                }

                let Ok(texto) = std::str::from_utf8(&data) else {
                    tracing::warn!("el canal de control recibio algo que no es texto");
                    return None;
                };

                let hecho = if label == POINTER_CHANNEL {
                    handler.handle_pointer(texto)
                } else {
                    handler.handle(texto)
                };
                match hecho {
                    Ok(Some(respuesta)) => {
                        responder(peer, &respuesta).await;
                    }
                    Ok(None) => {}
                    Err(error) => {
                        tracing::error!(%error, "fallo al atender una orden");
                    }
                }
            }
            PeerEvent::KeyframeWanted => estado.keyframe_wanted = true,
            PeerEvent::Bandwidth { kbps } => estado.red = kbps,
            // Es por donde se nota que el otro extremo se fue por las buenas.
            // La conexion por si sola tardaria medio minuto en darse por
            // perdida, y sin este canal ya no hay sesion que valga.
            PeerEvent::ChannelClosed { label } if label == CONTROL_CHANNEL => {
                return Some((CloseReason::PeerClosed, "el otro extremo cerro la sesion"));
            }
            PeerEvent::Phase(LinkPhase::Connected) => estado.con_camino = true,
            // Puede volver sola. Mientras tanto, una tecla que se quedo pulsada
            // seguiria escribiendo sin nadie que la suelte.
            PeerEvent::Phase(LinkPhase::Disconnected) => {
                tracing::info!("el otro extremo no contesta");
                estado.con_camino = false;
                if let Some(handler) = handler.as_mut() {
                    handler.release_inputs();
                }
            }
            PeerEvent::Phase(LinkPhase::Failed) => {
                return Some((
                    CloseReason::NetworkLost,
                    if handler.is_some() {
                        "se perdio la conexion entre los dos extremos"
                    } else {
                        "no se encontro ningun camino entre los dos extremos"
                    },
                ));
            }
            PeerEvent::Phase(LinkPhase::Closed) => {
                return Some((CloseReason::PeerClosed, "la conexion cifrada se cerro"));
            }
            _ => {}
        }
        None
    }

    /// Anota el fin de la sesion.
    ///
    /// Toma el recuento ya hecho y no el manejador: sostener una referencia al
    /// manejador mientras se espera obligaria a que fuese `Sync`, y el backend
    /// de entrada no tiene por que serlo.
    async fn end_session(
        &self,
        session_id: SessionId,
        controller: DeviceId,
        dropped: u64,
        counts: (u64, u64),
        motivo: Motivo,
    ) {
        if dropped > 0 {
            tracing::warn!(
                descartados = dropped,
                "la sesion recibio datos antes de autenticarse"
            );
        }
        let (applied, refused) = counts;
        self.emit(RuntimeEvent::SessionEnded {
            session_id,
            controller,
            reason: motivo.0,
            detail: motivo.1,
            applied,
            refused,
        })
        .await;
    }

    async fn emit(&self, event: RuntimeEvent) {
        // Si nadie escucha, el bucle sigue: los eventos son para la interfaz y
        // el historial, no para el funcionamiento.
        let _ = self.events.send(event).await;
    }
}

/// Una sesion que pide un dispositivo.
struct Peticion {
    session_id: SessionId,
    controller: DeviceInfo,
    capabilities: CapabilitySet,
    permissions: PermissionSet,
}

/// Lo que queda por atender de una noticia del enlace, ya anotada.
enum Oido {
    Mensaje(Box<ServerToClient>),
    Enlazado,
    SinEnlace,
    Rendido { attempts: u32 },
}

/// Lo que paso al llamar al timbre.
enum Puerta {
    /// Alguien acepto.
    Abierta,
    /// Nadie acepto, con el motivo.
    Cerrada(&'static str),
    /// Ya no hay a quien contestar, con el motivo.
    SeFue(&'static str),
}

/// Manda al servidor lo que se decidio sobre un emparejamiento.
async fn answer_pairing(sig: &mut Uplink, reply: Result<PairingReply, tokio::task::JoinError>) {
    match reply {
        Ok((pairing_id, controller_id, Some(outcome))) => {
            let _ = sig
                .send(ClientToServer::ResolvePairing {
                    pairing_id,
                    controller_id,
                    outcome,
                })
                .await;
        }
        Ok((_, _, None)) => {}
        Err(error) => {
            tracing::error!(%error, "se perdio la respuesta a un emparejamiento");
        }
    }
}

/// Contesta por el canal de control.
///
/// No poder contestar no cierra la sesion: si es que el otro extremo se fue, la
/// propia conexion lo dice enseguida, y con el motivo de verdad.
async fn responder(peer: &PeerSession, respuesta: &str) {
    if let Err(error) = peer.send(CONTROL_CHANNEL, respuesta.as_bytes()).await {
        tracing::warn!(%error, "no se pudo contestar por el canal de control");
    }
}

/// Dice al otro extremo por que se corta, sin dejar que eso retrase el corte.
async fn despedir(peer: &PeerSession, motivo: &str) {
    let aviso = SessionHandler::event(HostEvent::Closing {
        reason: motivo.to_owned(),
    });
    match aviso {
        Ok(aviso) => {
            let envio = async {
                responder(peer, &aviso).await;
                // Enviar es dejarlo en la cola: cerrar en el mismo instante la
                // tiraria antes de que saliera a la red.
                tokio::time::sleep(GOODBYE_FLUSH).await;
            };
            if tokio::time::timeout(GOODBYE_LIMIT, envio).await.is_err() {
                tracing::debug!("no dio tiempo a explicar el cierre");
            }
        }
        Err(error) => tracing::error!(%error, "no se pudo codificar la despedida"),
    }
}

/// Lo que se acordo al abrir la sesion, para poder volver a comprobarlo.
struct Trato {
    controller: DeviceInfo,
    capabilities: CapabilitySet,
    /// Lo que pidio el otro extremo. Los permisos en vigor son siempre esto
    /// cruzado con lo concedido: ampliar lo concedido no da nada que no pidiera.
    requested: PermissionSet,
    peer_key: DevicePublicKey,
}

/// Con que permisos sigue la sesion segun el registro de ahora mismo.
///
/// Pasa por la misma decision que al abrirla. Lo que no bastaria para empezar
/// una sesion no basta para seguir con ella.
fn vigentes(lookup: &dyn DeviceLookup, trato: &Trato) -> Result<PermissionSet, Motivo> {
    let record = lookup.get(trato.controller.id);
    if !record
        .as_ref()
        .is_some_and(|r| r.is_active() && r.public_key == trato.peer_key)
    {
        return Err((
            CloseReason::DeviceRevoked,
            "este equipo retiro la autorizacion de este dispositivo",
        ));
    }
    match admission::decide(
        record.as_ref(),
        &trato.controller,
        &trato.requested,
        &trato.capabilities,
        &admission::host_capabilities(),
    ) {
        // Que ahora haga falta aceptarla en el PC es para la proxima: esta ya
        // la acepto quien podia.
        Decision::Accept { permissions, .. } | Decision::NeedsConfirmation { permissions, .. } => {
            Ok(permissions)
        }
        Decision::Reject { .. } => Err((
            CloseReason::HostPolicy,
            "este dispositivo ya no tiene permiso para ver la pantalla",
        )),
    }
}

/// Termina cuando la sesion deja de estar autorizada, con el motivo.
async fn retirada(
    lookup: Arc<dyn DeviceLookup>,
    trato: &Trato,
    mut cambios: watch::Receiver<u64>,
) -> Motivo {
    loop {
        cambio(&mut cambios).await;
        if let Err(motivo) = vigentes(lookup.as_ref(), trato) {
            return motivo;
        }
    }
}

/// Espera al siguiente cambio del registro.
pub(crate) async fn cambio(cambios: &mut watch::Receiver<u64>) {
    if cambios.changed().await.is_err() {
        // El registro no avisa de cambios: no los habra.
        std::future::pending::<()>().await;
    }
}

/// Espera a que se pida parar. Si ya se pidio, vuelve enseguida.
async fn avisado(parar: &mut watch::Receiver<bool>) {
    if parar.wait_for(|parar| *parar).await.is_err() {
        // Quien avisa ya no existe: no hay nada que esperar.
        std::future::pending::<()>().await;
    }
}

/// Todo lo que tiene una sesion en marcha y hay que soltar al cerrarla.
struct Viva {
    estado: SessionState,
    permissions: PermissionSet,
    /// La conexion cifrada, cuando ya se abrio.
    peer: Option<PeerSession>,
    /// Quien ejecuta las ordenes. No existe hasta comprobar la atadura.
    handler: Option<SessionHandler>,
    /// Los archivos que se estan enviando.
    envios: JoinSet<()>,
    /// El envio de la pantalla.
    ///
    /// La pista de video existe desde que se abre la conexion, pero no sale
    /// nada por ella hasta que el bombeo arranca, y el bombeo no arranca hasta
    /// que se sabe quien hay al otro lado.
    bombeo: Option<Bombeo>,
    /// El envio del sonido, solo mientras se quiere oir.
    sonido: Option<Altavoz>,
}

/// Por que termino una sesion: motivo para el historial y texto para la persona.
type Motivo = (CloseReason, &'static str);

/// Cada cuanto se mira si alguien conecto o quito una pantalla.
const ENTRE_PANTALLAS: Duration = Duration::from_secs(1);

/// Los monitores que hay ahora, si se puede saber.
///
/// En un hilo aparte: mientras Windows recoloca las pantallas puede tardar, y el bucle
/// de la sesion atiende el raton.
async fn pantallas_de_ahora(fuente: &Arc<dyn CapturerSource>) -> Option<MonitorLayout> {
    let fuente = Arc::clone(fuente);
    tokio::task::spawn_blocking(move || fuente.monitors())
        .await
        .ok()
        .flatten()
}

/// Mira cada poco que monitores hay, hasta que se suelta lo que devuelve.
fn vigilar_pantallas(
    fuente: &Arc<dyn CapturerSource>,
) -> (mpsc::Receiver<MonitorLayout>, JoinSet<()>) {
    let (envia, recibe) = mpsc::channel(1);
    let fuente = Arc::clone(fuente);
    let mut vigia = JoinSet::new();
    vigia.spawn(async move {
        loop {
            tokio::time::sleep(ENTRE_PANTALLAS).await;
            if let Some(monitores) = pantallas_de_ahora(&fuente).await
                && envia.send(monitores).await.is_err()
            {
                return;
            }
        }
    });
    (recibe, vigia)
}

/// Pone la sesion al dia si cambiaron los monitores, y lo cuenta.
async fn cambiar_pantallas(
    peer: &PeerSession,
    handler: Option<&mut SessionHandler>,
    permissions: &PermissionSet,
    monitores: MonitorLayout,
) {
    let Some(handler) = handler else { return };
    if !handler.set_monitors(monitores.clone()) {
        return;
    }
    tracing::info!(
        cuantas = monitores.len(),
        se_ve = handler.active_monitor(),
        "cambiaron las pantallas del equipo"
    );
    // El mismo permiso que hace falta para preguntarlas.
    if permissions.has(Permission::ViewScreen)
        && let Ok(aviso) = SessionHandler::event(HostEvent::MonitorsChanged { layout: monitores })
    {
        responder(peer, &aviso).await;
    }
}

/// Que monitor hay que capturar, y desde que cambio de monitores.
const fn monitor_de(handler: &SessionHandler) -> (u8, u64) {
    (handler.active_monitor(), handler.monitor_changes())
}

/// El envio del sonido de una sesion. Al soltarlo, para.
struct Altavoz {
    control: Arc<SoundControl>,
    reenvio: tokio::task::JoinHandle<()>,
    /// La peticion que lo puso en marcha.
    peticion: u64,
}

impl Drop for Altavoz {
    fn drop(&mut self) {
        self.control.stop();
        self.reenvio.abort();
    }
}

/// Enciende o apaga el sonido segun lo que quiera la sesion.
///
/// El permiso ya lo comprobo el manejador, que solo existe con la atadura comprobada.
fn sincronizar_sonido(
    sonido: &mut Option<Altavoz>,
    handler: &SessionHandler,
    peer: &PeerSession,
    red: Option<u32>,
    fuente: SoundSource,
) {
    let Some(peticion) = handler.sound_wanted() else {
        *sonido = None;
        return;
    };
    if let Some(altavoz) = sonido
        && (!altavoz.reenvio.is_finished() || altavoz.peticion == peticion)
    {
        altavoz.control.adapt(red);
        return;
    }
    let Some(pista) = peer.sound() else { return };
    let control = SoundControl::new(red);
    let (envia, recibe) = mpsc::channel(sound::QUEUE_DEPTH);
    let suyo = Arc::clone(&control);
    let hilo = std::thread::Builder::new()
        .name("nexus-sonido".to_owned())
        .spawn(move || sound::serve(fuente, &suyo, &envia));
    if let Err(error) = hilo {
        // Sin hilo no hay quien envie: el reenvio acaba enseguida.
        tracing::error!(%error, "no se pudo crear el hilo del sonido");
    }
    *sonido = Some(Altavoz {
        control,
        reenvio: tokio::spawn(reenviar_sonido(peer.sender(), pista, recibe)),
        peticion,
    });
}

/// Saca por su pista el sonido que va llegando.
async fn reenviar_sonido(
    salida: PeerSender,
    pista: Arc<SoundSender>,
    mut paquetes: mpsc::Receiver<SoundOutput>,
) {
    while let Some(paquete) = paquetes.recv().await {
        match paquete {
            SoundOutput::Packet { data, skipped } => {
                let muestras = nexus_audio::FRAME_SAMPLES as u32;
                if let Err(error) = pista.send_packet(&data, muestras, skipped).await {
                    tracing::debug!(%error, "no se pudo enviar un paquete de sonido");
                }
            }
            SoundOutput::Broken { detail } => {
                avisar(&salida, HostEvent::SoundStopped { reason: detail }).await;
            }
        }
    }
}

/// Para todo lo que la sesion tenia en marcha, en el orden que importa.
///
/// El orden no es decorativo:
///
/// 1. Las teclas y botones pulsados se sueltan, y las subidas a medias tienen que borrar su archivo temporal antes de que
///    la sesion desaparezca.
/// 2. Las tareas de envio tienen que parar antes de cerrar la conexion.
/// 3. El bombeo se para al final, con su propio orden interno (ver
///    [`Bombeo::parar`]).
async fn cerrar_trabajos(
    handler: Option<&mut SessionHandler>,
    envios: &mut tokio::task::JoinSet<()>,
    bombeo: Option<Bombeo>,
) {
    if let Some(handler) = handler {
        handler.end();
    }
    envios.shutdown().await;
    if let Some(bombeo) = bombeo {
        bombeo.parar().await;
    }
}

/// El envio de la pantalla de una sesion, visto desde el bucle.
struct Bombeo {
    /// Por donde se le piden cambios al hilo que captura.
    ordenes: std::sync::mpsc::Sender<ScreenCommand>,
    /// El hilo que captura.
    hilo: std::thread::JoinHandle<()>,
    /// La tarea que saca los fotogramas por la pista de video.
    reenvio: tokio::task::JoinHandle<()>,
    /// Peticiones de pantalla ya atendidas.
    ///
    /// Pedirla otra vez con la pantalla en marcha significa "he perdido el
    /// hilo": lo que hace falta es un fotograma completo.
    peticiones: u64,
    /// Calidad, monitor (ver [`monitor_de`]) y escala con la pantalla quieta que el bombeo ya conoce.
    ///
    /// Sin esto habria que repetirle la orden en cada vuelta del bucle, y cada
    /// cambio de calidad rehace el codificador y obliga a un fotograma
    /// completo: repetirlo sin motivo se veria como un parpadeo.
    visto: (QualityProfile, (u8, u64), u8),
    /// Ajusta la calidad pedida a lo que cabe por la red.
    adaptar: Adaptation,
}

impl Bombeo {
    /// Si el hilo de captura ya acabo, porque la captura se rompio.
    ///
    /// La sesion sigue, y volver a pedir la pantalla arranca otro.
    fn terminado(&self) -> bool {
        self.hilo.is_finished()
    }

    /// Pone al hilo de captura al dia con lo que la sesion pidio.
    ///
    /// `perdio_el_hilo` es que el decodificador del otro extremo pidio un
    /// fotograma completo por su cuenta. Para el que captura es lo mismo que
    /// volver a pedir la pantalla.
    fn sincronizar(&mut self, handler: &SessionHandler, perdio_el_hilo: bool, red: Option<u32>) {
        // Con el hilo terminado no se da nada por atendido: la peticion tiene
        // que seguir viva para que el bucle arranque otro.
        if self.terminado() {
            return;
        }
        if perdio_el_hilo || handler.screen_requests() > self.peticiones {
            self.peticiones = handler.screen_requests();
            let _ = self.ordenes.send(ScreenCommand::Keyframe);
        }

        let pedida = handler.quality();
        let calidad = self.adaptar.profile(pedida, red, Instant::now());
        // Lo que se recorta por la red es para que se mueva: quieta, va entera.
        let ahora = (calidad, monitor_de(handler), pedida.scale_percent);
        if (ahora.0, ahora.2) != (self.visto.0, self.visto.2) {
            tracing::debug!(?red, ?calidad, "cambia la calidad de la pantalla");
            let _ = self
                .ordenes
                .send(ScreenCommand::Quality(calidad, pedida.scale_percent));
        }
        if ahora.1 != self.visto.1 {
            let _ = self.ordenes.send(ScreenCommand::Monitor(ahora.1.0));
        }
        self.visto = ahora;
    }

    /// Para el bombeo y espera a que todo lo suyo termine.
    ///
    /// El orden importa: primero se corta el reenvio, porque eso suelta la
    /// cola de fotogramas y desbloquea al hilo de captura si estuviera
    /// esperando sitio; si se hiciera al contrario, esperar al hilo podria no
    /// terminar nunca. Soltar el extremo de ordenes es la senal de parada, y
    /// la espera por el hilo va al grupo de bloqueo porque puede estar a mitad
    /// de codificar un fotograma.
    async fn parar(self) {
        self.reenvio.abort();
        let _ = self.reenvio.await;
        drop(self.ordenes);
        let espera = tokio::task::spawn_blocking(move || self.hilo.join());
        if tokio::time::timeout(CLOSE_STEP, espera).await.is_err() {
            tracing::error!("el hilo de captura no termino a tiempo; la sesion se cierra igual");
        }
    }
}

/// Saca por la pista de video lo que va produciendo el hilo de captura.
///
/// Vive en su propia tarea a proposito: `send_frame` puede tardar lo que tarde
/// la red, y esa espera no puede caer sobre el bucle de la sesion, que es
/// quien atiende la senalizacion, el teclado y las transferencias.
///
/// Termina cuando el hilo de captura suelta su extremo, que es lo que ocurre
/// tanto al acabar la sesion como al romperse la captura.
async fn reenviar_pantalla(
    salida: PeerSender,
    pista: Arc<ScreenSender>,
    mut fotogramas: mpsc::Receiver<ScreenOutput>,
) {
    while let Some(cosa) = fotogramas.recv().await {
        match cosa {
            ScreenOutput::Frame {
                data,
                captured_at,
                keyframe,
            } => {
                if let Err(error) = pista.send_frame(&data, captured_at, keyframe).await {
                    tracing::warn!(%error, keyframe, "no se pudo enviar un fotograma");
                }
            }
            ScreenOutput::Refused { detail } => {
                tracing::warn!(detail, "el hilo de captura no pudo aplicar una orden");
            }
            ScreenOutput::Broken { detail } => {
                tracing::error!(detail, "se dejo de enviar la pantalla");
                avisar(&salida, HostEvent::ScreenStopped { reason: detail }).await;
            }
        }
    }
}

/// Dice al otro extremo que la pantalla o el sonido dejaron de llegar, y por que.
///
/// Sin esto, la imagen se quedaria congelada y pareceria un problema de red.
async fn avisar(salida: &PeerSender, aviso: HostEvent) {
    match SessionHandler::event(aviso) {
        Ok(aviso) => {
            if let Err(error) = salida.send(CONTROL_CHANNEL, aviso.as_bytes()).await {
                tracing::warn!(%error, "no se pudo avisar de que algo paro");
            }
        }
        Err(error) => tracing::error!(%error, "no se pudo codificar un aviso"),
    }
}

/// Ordenes aplicadas y rechazadas, o ceros si la sesion nunca llego a abrirse.
/// Envia por el canal de control el progreso que cuente una tarea de envio.
async fn anunciar_progreso(
    peer: &PeerSession,
    handler: Option<&mut SessionHandler>,
    reporte: &TransferReport,
) {
    let Some(handler) = handler else { return };
    let evento = match handler.handle_transfer_report(reporte) {
        Ok(Some(evento)) => evento,
        Ok(None) => return,
        Err(error) => {
            tracing::error!(%error, "no se pudo codificar un progreso");
            return;
        }
    };
    if let Err(error) = peer.send(CONTROL_CHANNEL, evento.as_bytes()).await {
        tracing::warn!(%error, "no se pudo enviar el progreso de una transferencia");
    }
}

/// Pone en marcha las descargas que el manejador dejo aceptadas.
fn arrancar_descargas(
    peer: &PeerSession,
    handler: Option<&mut SessionHandler>,
    reportes: &mpsc::Sender<TransferReport>,
    envios: &mut tokio::task::JoinSet<()>,
) {
    let Some(handler) = handler else { return };
    while let Some(descarga) = handler.take_pending_download() {
        envios.spawn(enviar_archivo(descarga, peer.sender(), reportes.clone()));
    }
}

/// Por debajo de esto no merece la pena otro trozo: ver [`leer_tanda`].
const TROZO_MINIMO: usize = 4 * 1024;

/// Lee del disco los trozos de una tanda, ya listos para enviar.
///
/// El ultimo nunca es minusculo, porque de uno asi no se sabe cuando llega.
/// Devuelve tambien los bytes del archivo que llevan y si es el final.
fn leer_tanda(
    lector: &mut nexus_file_transfer::ChunkReader,
    bytes: usize,
) -> nexus_file_transfer::FileResult<(Vec<Vec<u8>>, usize, bool)> {
    let mut trozos = Vec::new();
    let mut leidos = 0;
    while bytes.saturating_sub(leidos) >= TROZO_MINIMO {
        let Some(marco) = lector.next_frame_up_to(bytes - leidos)? else {
            return Ok((trozos, leidos, true));
        };
        trozos.push(marco.encode());
        match marco {
            Frame::Data { payload, .. } => leidos += payload.len(),
            Frame::End { .. } | Frame::Abort { .. } => return Ok((trozos, leidos, true)),
        }
    }
    Ok((trozos, leidos, false))
}

/// Envia un archivo por el canal de archivos, tanda a tanda.
///
/// Corre en su propia tarea por una razon concreta: enviar dos gigabytes desde
/// el bucle que atiende el raton dejaria el raton congelado hasta terminar.
///
/// Cada tanda espera a que haya llegado la anterior, y su tamano lo decide
/// [`Courier`] para que la imagen no se pare. Por eso la memoria que usa una
/// descarga tampoco depende del tamano del archivo.
async fn enviar_archivo(
    descarga: Download,
    envia: PeerSender,
    reportes: mpsc::Sender<TransferReport>,
) {
    let Download {
        transfer_id,
        reader,
        cancelled,
        ..
    } = descarga;
    let mut lector = reader;
    let mut enviados = 0_u64;
    let mut ritmo = Courier::default();

    let como = loop {
        if cancelled.load(std::sync::atomic::Ordering::Relaxed) {
            break TransferOutcome::Cancelled;
        }

        // Leer del disco bloquea el hilo. En un ejecutor asincrono eso frena
        // todo lo demas que ese hilo tuviera entre manos, asi que la lectura se
        // hace en el grupo de hilos que existe para eso. El lector va y vuelve
        // porque no se puede prestar a otro hilo.
        let bytes = ritmo.next_burst(Instant::now());
        let leido = tokio::task::spawn_blocking(move || {
            let tanda = leer_tanda(&mut lector, bytes);
            (tanda, lector)
        })
        .await;
        let (trozos, bytes, final_) = match leido {
            Ok((Ok(tanda), devuelto)) => {
                lector = devuelto;
                tanda
            }
            Ok((Err(error), _)) => break TransferOutcome::Failed(error.to_string()),
            Err(error) => break TransferOutcome::Failed(error.to_string()),
        };

        let empieza = Instant::now();
        if let Err(error) = envia.deliver(&trozos).await {
            break TransferOutcome::Failed(error.to_string());
        }
        enviados = enviados.saturating_add(bytes as u64);
        if final_ {
            break TransferOutcome::Completed;
        }

        // El progreso intermedio no espera: si la cola esta llena, mas vale
        // perder una actualizacion de la barra que frenar el envio. Por eso el
        // informe lleva el total y no el incremento.
        let _ = reportes.try_send(TransferReport {
            transfer_id,
            sent_bytes: enviados,
            outcome: None,
        });
        let pausa = ritmo.delivered(Instant::now(), bytes, empieza.elapsed());
        tokio::time::sleep(pausa).await;
    };

    // El final si espera sitio en la cola: perderlo dejaria la transferencia
    // marcada como activa para siempre.
    let _ = reportes
        .send(TransferReport {
            transfer_id,
            sent_bytes: enviados,
            outcome: Some(como),
        })
        .await;
}

fn recuento(handler: Option<&SessionHandler>) -> (u64, u64) {
    handler.map_or((0, 0), |h| (h.applied(), h.refused()))
}

/// Lo que se va sabiendo de una sesion mientras se negocia.
struct SessionState {
    session_id: SessionId,
    controller: DeviceId,
    host: DeviceId,
    local: Option<nexus_security::DtlsFingerprint>,
    remote: Option<nexus_security::DtlsFingerprint>,
    proof: Option<BindingProof>,
    dropped: u64,
    /// El decodificador del otro extremo pide un fotograma completo.
    keyframe_wanted: bool,
    /// Kilobits por segundo que caben por la red, si hay que limitarse.
    red: Option<u32>,
    /// Si el servidor todavia sabe de esta sesion.
    ///
    /// Deja de saberlo en cuanto se corta cualquiera de los dos enlaces. La
    /// sesion puede seguir, pero hablarle de ella ya no tiene sentido.
    en_el_servidor: bool,
    /// Si ahora mismo hay camino hasta el otro extremo.
    con_camino: bool,
}

impl SessionState {
    const fn new(session_id: SessionId, controller: DeviceId, host: DeviceId) -> Self {
        Self {
            session_id,
            controller,
            host,
            local: None,
            remote: None,
            proof: None,
            dropped: 0,
            keyframe_wanted: false,
            red: None,
            en_el_servidor: true,
            con_camino: false,
        }
    }

    /// La vista de la atadura, si ya se conocen las dos huellas.
    fn binding(&self) -> Option<SessionBinding> {
        Some(SessionBinding {
            session_id: self.session_id,
            role: AuthRole::Host,
            local_device: self.host,
            remote_device: self.controller,
            local_fingerprint: self.local.clone()?,
            remote_fingerprint: self.remote.clone()?,
        })
    }

    /// Comprueba la prueba recibida, si ya estan todas las piezas.
    ///
    /// `None` mientras falte algo; `Some(false)` si no cuadra.
    fn verify(&self, peer_key: &DevicePublicKey) -> Option<bool> {
        let vista = self.binding()?;
        let prueba = self.proof.as_ref()?;
        match vista.verify_peer(prueba, peer_key) {
            Ok(()) => Some(true),
            Err(error) => {
                tracing::error!(%error, "la atadura de sesion no cuadra");
                Some(false)
            }
        }
    }
}

/// El backend de entrada de esta plataforma.
///
/// En Windows es el que llama a `SendInput`. En cualquier otra plataforma el
/// propio backend contesta que no esta admitida, de modo que la sesion se abre
/// y cada orden se rechaza con un motivo, en lugar de aceptarlas y no hacer
/// nada.
#[derive(Debug, Clone, Copy)]
pub struct PlatformInjectors;

impl InjectorSource for PlatformInjectors {
    fn create(&self) -> Box<dyn InputInjector + Send> {
        nexus_input::default_injector().unwrap_or_else(|error| {
            // Crear el backend fallo de verdad: no es que la plataforma no
            // este admitida. Se dice el motivo en cada orden en lugar de
            // fingir que la sesion controla algo.
            tracing::error!(%error, "no se pudo crear el backend de entrada");
            Box::new(UnavailableInjector {
                reason: error.to_string(),
            })
        })
    }
}

/// Backend que rechaza todo y explica por que.
#[derive(Debug)]
struct UnavailableInjector {
    reason: String,
}

impl InputInjector for UnavailableInjector {
    fn name(&self) -> &'static str {
        "no disponible"
    }

    fn inject(&mut self, _input: &nexus_input::ResolvedInput) -> nexus_input::InputResult<()> {
        Err(nexus_input::InputError::SystemRejected(self.reason.clone()))
    }

    fn release_all(&mut self) -> nexus_input::InputResult<()> {
        Ok(())
    }
}

/// Registro en memoria, para pruebas y para el arranque.
#[derive(Debug, Default)]
pub struct InMemoryLookup {
    devices: std::collections::HashMap<DeviceId, DeviceRecord>,
}

impl InMemoryLookup {
    /// Registro vacio.
    #[must_use]
    pub fn new() -> Self {
        Self::default()
    }

    /// Anade un dispositivo emparejado.
    pub fn insert(&mut self, record: DeviceRecord) {
        self.devices.insert(record.info.id, record);
    }
}

impl DeviceLookup for InMemoryLookup {
    fn get(&self, device_id: DeviceId) -> Option<DeviceRecord> {
        self.devices.get(&device_id).cloned()
    }
}

/// Inyector que anota, para pruebas y diagnostico.
#[derive(Debug, Clone, Default)]
pub struct RecordingInjectors {
    recorded: Arc<std::sync::Mutex<Vec<nexus_input::ResolvedInput>>>,
    releases: Arc<std::sync::atomic::AtomicUsize>,
}

impl RecordingInjectors {
    /// Ordenes que han llegado, en orden.
    ///
    /// # Panics
    ///
    /// No entra en panico: un cerrojo envenenado se recupera.
    #[must_use]
    pub fn recorded(&self) -> Vec<nexus_input::ResolvedInput> {
        self.recorded
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .clone()
    }

    /// Cuantas veces se pidio soltar todo lo pulsado.
    #[must_use]
    pub fn releases(&self) -> usize {
        self.releases.load(std::sync::atomic::Ordering::SeqCst)
    }
}

impl InjectorSource for RecordingInjectors {
    fn create(&self) -> Box<dyn InputInjector + Send> {
        Box::new(self.clone())
    }
}

impl InputInjector for RecordingInjectors {
    fn name(&self) -> &'static str {
        "registro"
    }

    fn inject(&mut self, input: &nexus_input::ResolvedInput) -> nexus_input::InputResult<()> {
        self.recorded
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .push(input.clone());
        Ok(())
    }

    fn release_all(&mut self) -> nexus_input::InputResult<()> {
        self.releases
            .fetch_add(1, std::sync::atomic::Ordering::SeqCst);
        Ok(())
    }
}

/// Marca temporal actual, para el historial.
#[must_use]
pub fn now() -> Timestamp {
    Timestamp::now()
}
