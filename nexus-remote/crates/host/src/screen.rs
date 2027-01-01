//! El bombeo de la pantalla: capturar, codificar y entregar.
//!
//! Une tres piezas que ya existian por separado —el capturador, el regulador
//! de ritmo y el codificador— y toma las decisiones que ninguna de ellas puede
//! tomar sola.
//!
//! ## Las decisiones que se toman aqui
//!
//! **Cuando capturar.** No en cuanto se pueda: al ritmo que pida el perfil de
//! calidad. Capturar mas deprisa de lo que se envia solo gasta CPU para tirar
//! el resultado.
//!
//! **Que hacer cuando no hay nada nuevo.** El capturador avisa de que la
//! pantalla no ha cambiado. Eso no es un fallo y no se trata como tal: no
//! enviar nada es la mejor compresion que existe.
//!
//! **Que no quede nada sin llegar.** Con la pantalla quieta no llegan capturas
//! nuevas, y aun asi puede haber algo que enviar: un fotograma completo que el
//! otro extremo pidio, una calidad recien cambiada, o el ultimo cambio si el
//! codificador se lo salto para no pasarse de tasa. Por eso se guarda la ultima
//! captura y se vuelve a codificar mientras quede algo pendiente.
//!
//! **Que lo quieto se vea nitido.** Con poca red, lo que se mueve sale borroso. Al
//! parar, se repite la misma imagen un momento: el codificador gasta en detalle lo
//! que ya no gasta en movimiento, sin pasarse de la tasa. Y si se enviaba reducida,
//! va a tamano entero hasta que vuelva a moverse mas de lo que cabe.
//!
//! **Cuando rendirse.** Un fallo de captura suelto es normal: ocurre al
//! cambiar la resolucion, al bloquear la sesion o al entrar un juego a
//! pantalla completa. Cortar la sesion por uno seria aparatoso. Pero fallar
//! siempre significa que algo se rompio de verdad, y seguir intentandolo en
//! silencio dejaria al otro extremo mirando una imagen congelada sin saber por
//! que. Se aguanta un tiempo y despues se dice.
//!
//! ## Por que esto es sincrono
//!
//! Capturar y codificar son trabajo de CPU, no de espera. Ponerlos en una
//! funcion asincrona daria la falsa impresion de que se pueden intercalar con
//! otra cosa: no se pueden, ocupan el hilo mientras duran. Quien llama lo
//! ejecuta en el grupo de hilos que existe para eso.

use std::sync::mpsc;
use std::time::{Duration, Instant};

use nexus_capture::capturer::ScreenCapturer;
use nexus_capture::error::CaptureError;
use nexus_capture::frame::Frame;
use nexus_capture::pacing::FramePacer;
use nexus_core::monitor::MonitorLayout;
use nexus_core::{QualityProfile, Timestamp};
use nexus_video::{EncodedFrame, Encoder, VideoError, best_encoder};

/// Tiempo fallando sin una sola captura buena antes de darse por vencido.
///
/// Es tiempo y no numero de intentos: lo que tarda Windows en recuperarse de un
/// cambio de resolucion no depende de cuantas veces se le pregunte.
const PACIENCIA: Duration = Duration::from_secs(5);

/// Espera entre intentos mientras la captura falla.
const ESPERA_TRAS_FALLO: Duration = Duration::from_millis(100);

/// Separacion minima entre fotogramas completos pedidos.
///
/// Uno completo pesa muchas veces lo que uno normal. Quien pierde paquetes lo
/// pide varias veces seguidas, y contestar a todas empeoraria justo la
/// congestion que los perdio. Lo pedido no se olvida: se atiende al cumplirse.
const ENTRE_COMPLETOS: Duration = Duration::from_millis(300);

/// Lo que tiene que llevar quieta la pantalla para empezar a afinar la imagen.
///
/// Mas que lo que separa dos imagenes de un video: si no, cada una saldria dos veces.
const QUIETA: Duration = Duration::from_millis(100);

/// Cuanto se sigue repitiendo la imagen desde la ultima vez que llevo algo.
///
/// Tras mucho movimiento, la tarjeta grafica compensa lo que se paso de tasa con un
/// segundo o mas de repeticiones vacias antes de empezar a dar detalle.
const AFINAR: Duration = Duration::from_secs(2);

/// Lo que tiene que llevar sin moverse nada grande para enviarla a tamano entero.
///
/// Mas que [`QUIETA`]: con poca red esa imagen tarda mas de un segundo en pasar, y no
/// conviene mandarla en cada pausa de quien esta desplazando una pagina.
const ASENTADA: Duration = Duration::from_secs(1);

/// Cuanta linea puede deber lo que se mueve antes de volver al tamano reducido.
const DEUDA: Duration = Duration::from_millis(250);

/// A partir de cuantos bytes se considera que un fotograma lleva algo.
///
/// Un cursor que parpadea pesa menos, y no merece repetir nada. Una imagen ya
/// afinada pesa menos de veinte.
const LLEVA_ALGO: usize = 2_000;

/// Lo que produce una vuelta del bombeo.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Pumped {
    /// Hay un fotograma listo para enviar.
    Frame(EncodedFrame),
    /// Todavia no toca, o la pantalla no ha cambiado. No es un fallo.
    Nothing,
    /// La captura se rompio y no se recupera.
    Broken {
        /// Motivo, para el registro y para el otro extremo.
        detail: String,
    },
}

/// Si la pantalla se mueve, y cuanto pesa lo que se mueve.
#[derive(Debug)]
struct Movimiento {
    /// Si se da por quieta y se ensena a tamano entero. Ver [`ASENTADA`].
    asentada: bool,
    /// Cuando cambio por ultima vez algo grande.
    ultimo: Timestamp,
    /// Bytes de mas que lleva enviados lo que se mueve, y cuando se conto.
    deuda: (u64, Timestamp),
}

/// Captura la pantalla, la codifica y la entrega lista para enviar.
pub struct ScreenPump {
    capturer: Box<dyn ScreenCapturer>,
    encoder: Box<dyn Encoder>,
    pacer: FramePacer,
    profile: QualityProfile,
    monitor: u8,
    /// Desde cuando falla la captura, si es que falla.
    falla_desde: Option<Timestamp>,
    /// Ultima captura buena, para poder repetirla con la pantalla quieta.
    ultima: Option<Frame>,
    /// Si lo ultimo capturado todavia no ha llegado al otro extremo.
    pendiente: bool,
    /// Si alguien pidio un fotograma completo que aun no ha salido.
    completo_pedido: bool,
    /// Cuando salio el ultimo completo.
    ultimo_completo: Option<Timestamp>,
    /// Lo que ocupo, en bytes.
    peso_del_completo: usize,
    /// Cuando cambio la pantalla por ultima vez.
    ultimo_cambio: Timestamp,
    /// Cuando acaba de pasar por la red el ultimo fotograma que llevaba algo, mas o
    /// menos. Ver [`AFINAR`].
    ultimo_con_algo: Option<Timestamp>,
    /// Escala a la que se ensena lo que no se mueve.
    escala_quieta: u8,
    /// Si la pantalla se mueve o no.
    movimiento: Movimiento,
    /// Si el codificador acaba de rehacerse: lo siguiente pesa sin que nada se mueva.
    recien_hecho: bool,
    /// Fotogramas entregados desde que empezo.
    delivered: u64,
}

impl std::fmt::Debug for ScreenPump {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("ScreenPump")
            .field("capturador", &self.capturer.name())
            .field("codificador", &self.encoder.name())
            .field("monitor", &self.monitor)
            .field("entregados", &self.delivered)
            .finish_non_exhaustive()
    }
}

impl ScreenPump {
    /// Prepara el bombeo sobre un monitor concreto.
    ///
    /// # Errors
    ///
    /// Lo que devuelva el capturador al enumerar o seleccionar, y
    /// [`CaptureError::System`] si el codificador no se puede preparar para el
    /// tamano de ese monitor.
    pub fn new(
        mut capturer: Box<dyn ScreenCapturer>,
        monitor: u8,
        profile: &QualityProfile,
    ) -> Result<Self, CaptureError> {
        let layout = capturer.enumerate_monitors()?;
        let (width, height) = size_of(&layout, monitor)?;
        capturer.select_monitor(monitor)?;

        let encoder = best_encoder(width, height, profile)
            .map_err(|e| CaptureError::System(e.to_string()))?;

        Ok(Self {
            capturer,
            encoder,
            pacer: FramePacer::from_profile(profile),
            profile: *profile,
            monitor,
            falla_desde: None,
            ultima: None,
            pendiente: false,
            completo_pedido: false,
            ultimo_completo: None,
            peso_del_completo: 0,
            ultimo_cambio: Timestamp(0),
            ultimo_con_algo: None,
            escala_quieta: profile.scale_percent,
            movimiento: Movimiento {
                asentada: false,
                ultimo: Timestamp(0),
                deuda: (0, Timestamp(0)),
            },
            recien_hecho: true,
            delivered: 0,
        })
    }

    /// Monitor que se esta capturando.
    #[must_use]
    pub const fn monitor(&self) -> u8 {
        self.monitor
    }

    /// Fotogramas entregados desde que empezo.
    #[must_use]
    pub const fn delivered(&self) -> u64 {
        self.delivered
    }

    /// Da una vuelta: captura si toca, codifica si hay algo que enviar.
    pub fn tick(&mut self, now: Timestamp) -> Pumped {
        if !self.pacer.should_capture(now) {
            return Pumped::Nothing;
        }

        match self.capturer.capture_frame(now) {
            Ok(frame) => {
                self.falla_desde = None;
                self.ultima = Some(frame);
                self.ultimo_cambio = now;
                self.pendiente = true;
            }
            // La pantalla no ha cambiado. Es lo normal y lo deseable.
            Err(CaptureError::WouldBlock) => {
                self.falla_desde = None;
                self.pacer.record_drop();
            }
            Err(error) => return self.anotar_fallo(now, &error),
        }

        if self.toca_completo(now) {
            self.encoder.request_keyframe();
            self.pendiente = self.ultima.is_some();
        }
        if !self.movimiento.asentada
            && self.ultima.is_some()
            && now.abs_diff(self.movimiento.ultimo) >= ASENTADA
        {
            self.asentar(true, now);
        }
        if !self.pendiente && !self.se_puede_afinar(now) {
            return Pumped::Nothing;
        }
        self.pacer.record_capture(now);
        self.codificar(now)
    }

    /// Si repetir la ultima captura todavia puede mejorar lo que se ve.
    fn se_puede_afinar(&self, now: Timestamp) -> bool {
        self.ultima.is_some()
            && now.abs_diff(self.ultimo_cambio) >= QUIETA
            && self
                .ultimo_con_algo
                .is_some_and(|antes| now >= antes && now.abs_diff(antes) < AFINAR)
    }

    /// Lo que tarda en pasar por la red algo de ese peso.
    fn en_pasar(&self, bytes: usize) -> Duration {
        let kbps = u64::from(self.profile.target_bitrate_kbps.max(1));
        Duration::from_millis(bytes as u64 * 8 / kbps)
    }

    /// Pasa a ensenar la pantalla como quieta, o como en movimiento.
    ///
    /// Si no se puede, se sigue como estaba y se vuelve a intentar mas tarde.
    fn asentar(&mut self, asentada: bool, now: Timestamp) {
        self.movimiento.ultimo = now;
        self.movimiento.deuda = (0, now);
        if let Err(error) = self.ajustar(self.profile, self.escala_quieta, asentada) {
            tracing::warn!(%error, asentada, "no se pudo cambiar el tamano de la imagen");
        }
    }

    /// Apunta lo que pesa un cambio de la pantalla, y dice si no cabe asi.
    ///
    /// Un cursor que parpadea o unas letras no cuentan: cada vuelta al tamano
    /// reducido cuesta un fotograma completo.
    fn no_cabe(&mut self, bytes: usize, now: Timestamp) -> bool {
        if bytes < LLEVA_ALGO {
            return false;
        }
        let por_ms = u64::from(self.profile.target_bitrate_kbps) / 8;
        let (debia, antes) = self.movimiento.deuda;
        let pasado = u64::try_from(now.abs_diff(antes).as_millis()).unwrap_or(u64::MAX);
        let debe = debia.saturating_sub(pasado.saturating_mul(por_ms)) + bytes as u64;
        self.movimiento.deuda = (debe, now);
        if !self.movimiento.asentada {
            self.movimiento.ultimo = now;
        }
        // Si reducirla no cambia nada ahora, mejor darla ya por movida: asi, si la red
        // baja mientras se mueve, se reduce en el acto.
        self.movimiento.asentada
            && (self.en_uso() == self.profile
                || debe > por_ms * u64::try_from(DEUDA.as_millis()).unwrap_or(u64::MAX))
    }

    /// Si hay que atender ya la peticion de un fotograma completo.
    ///
    /// Con poca red, el anterior puede estar todavia de camino. Mandar otro antes de
    /// que haya tenido tiempo de llegar solo retrasaria a los dos.
    fn toca_completo(&self, now: Timestamp) -> bool {
        let espera = ENTRE_COMPLETOS.max(self.en_pasar(self.peso_del_completo) * 2);
        self.completo_pedido
            && self
                .ultimo_completo
                .is_none_or(|antes| now.abs_diff(antes) >= espera)
    }

    /// Anota un fallo de captura y decide si ya son demasiados.
    fn anotar_fallo(&mut self, now: Timestamp, error: &CaptureError) -> Pumped {
        let desde = *self.falla_desde.get_or_insert(now);
        let lleva = now.abs_diff(desde);
        if lleva >= PACIENCIA {
            return Pumped::Broken {
                detail: format!("la captura lleva {} s fallando: {error}", lleva.as_secs()),
            };
        }
        tracing::debug!(%error, ?lleva, "fallo de captura, se reintenta");
        Pumped::Nothing
    }

    /// Codifica la ultima captura.
    fn codificar(&mut self, now: Timestamp) -> Pumped {
        let Some(frame) = self.ultima.as_ref() else {
            return Pumped::Nothing;
        };

        let resultado = match self.encoder.encode(frame) {
            // La pantalla cambio de tamano: alguien cambio la resolucion o giro
            // el monitor. El codificador se prepara para un tamano, asi que se
            // hace otro. Empieza por un fotograma completo con cabecera nueva,
            // que es todo lo que el otro extremo necesita para seguir.
            Err(VideoError::BadDimensions { .. }) => {
                tracing::info!(
                    ancho = frame.width,
                    alto = frame.height,
                    "la pantalla cambio de tamano"
                );
                self.recien_hecho = true;
                best_encoder(frame.width, frame.height, &self.en_uso()).and_then(|mut nuevo| {
                    let salida = nuevo.encode(frame);
                    self.encoder = nuevo;
                    salida
                })
            }
            otro => otro,
        };

        match resultado {
            Ok(Some(codificado)) => {
                let peso = codificado.data.len();
                let se_movio = self.pendiente && !self.recien_hecho && !self.completo_pedido;
                if se_movio && self.no_cabe(peso, now) {
                    let reducida = self.en_uso() != self.profile;
                    self.asentar(false, now);
                    if reducida && !self.movimiento.asentada {
                        // Este no se envia: el siguiente es completo y no lo necesita.
                        return self.codificar(now);
                    }
                }
                self.pendiente = false;
                self.recien_hecho = false;
                if codificado.keyframe {
                    self.completo_pedido = false;
                    self.ultimo_completo = Some(now);
                    self.peso_del_completo = peso;
                }
                if peso >= LLEVA_ALGO {
                    // Repetir mientras uno grande pasa solo haria cola, y con cola no se
                    // captura: si algo se moviera, tardaria en verse.
                    let cola = self.en_pasar(peso).saturating_sub(DEUDA);
                    self.ultimo_con_algo = Some(now.saturating_add(cola));
                }
                self.delivered = self.delivered.saturating_add(1);
                Pumped::Frame(codificado)
            }
            // El codificador se lo salto para no pasarse de tasa. Sigue
            // pendiente: si la pantalla se queda quieta justo aqui, esto era lo
            // ultimo que habia que ensenar.
            Ok(None) => Pumped::Nothing,
            Err(error) => Pumped::Broken {
                detail: format!("el codificador fallo: {error}"),
            },
        }
    }

    /// La calidad con la que se esta codificando ahora mismo.
    fn en_uso(&self) -> QualityProfile {
        QualityProfile {
            scale_percent: if self.movimiento.asentada {
                self.escala_quieta
            } else {
                self.profile.scale_percent
            },
            ..self.profile
        }
    }

    /// Cambia el perfil de calidad, y la escala para cuando nada se mueva.
    ///
    /// Si solo cambia la tasa, se le dice al codificador y sigue. Si no, se rehace:
    /// el tamano y el ritmo son parte de como se preparo. Entonces el siguiente
    /// fotograma sera completo, porque el otro extremo no puede decodificar lo nuevo
    /// a partir de lo viejo.
    ///
    /// # Errors
    ///
    /// [`CaptureError::System`] si el codificador no se puede rehacer; en ese
    /// caso se **mantiene** el que habia, que es mejor que quedarse sin
    /// ninguno.
    pub fn set_quality(
        &mut self,
        profile: &QualityProfile,
        still_scale: u8,
    ) -> Result<(), CaptureError> {
        self.ajustar(*profile, still_scale, self.movimiento.asentada)
    }

    fn ajustar(
        &mut self,
        profile: QualityProfile,
        escala_quieta: u8,
        asentada: bool,
    ) -> Result<(), CaptureError> {
        let antes = (self.profile, self.escala_quieta, self.movimiento.asentada);
        let en_uso = self.en_uso();
        (self.profile, self.escala_quieta, self.movimiento.asentada) =
            (profile, escala_quieta, asentada);
        let nuevo = self.en_uso();
        let solo_la_tasa = QualityProfile {
            target_bitrate_kbps: nuevo.target_bitrate_kbps,
            ..en_uso
        } == nuevo;
        if nuevo == en_uso || (solo_la_tasa && self.encoder.set_bitrate(nuevo.target_bitrate_kbps))
        {
            return Ok(());
        }

        let encoder = self
            .capturer
            .enumerate_monitors()
            .and_then(|layout| size_of(&layout, self.monitor))
            .and_then(|(width, height)| {
                best_encoder(width, height, &nuevo).map_err(|e| CaptureError::System(e.to_string()))
            });
        match encoder {
            Ok(encoder) => self.encoder = encoder,
            Err(error) => {
                (self.profile, self.escala_quieta, self.movimiento.asentada) = antes;
                return Err(error);
            }
        }
        self.pacer.set_target_fps(nuevo.target_fps);
        self.recien_hecho = true;
        // Que se vea ya, aunque la pantalla no se mueva.
        self.pendiente = self.ultima.is_some();
        Ok(())
    }

    /// Cambia el monitor que se captura, o vuelve a empezar con el mismo si las
    /// pantallas del equipo han cambiado.
    ///
    /// # Errors
    ///
    /// [`CaptureError::UnknownMonitor`] si no existe, o
    /// [`CaptureError::System`] si el codificador no se puede rehacer para el
    /// nuevo tamano. En los dos casos se sigue capturando el de antes.
    pub fn select_monitor(&mut self, index: u8) -> Result<(), CaptureError> {
        self.capturer.refresh_monitors()?;
        let layout = self.capturer.enumerate_monitors()?;
        let (width, height) = size_of(&layout, index)?;

        // El codificador primero: si falla, no se ha cambiado de monitor y la
        // sesion sigue viendo lo que veia.
        let encoder = best_encoder(width, height, &self.en_uso())
            .map_err(|e| CaptureError::System(e.to_string()))?;
        self.capturer.select_monitor(index)?;

        self.encoder = encoder;
        self.monitor = index;
        // La ultima captura es del monitor anterior: repetirla seria ensenar
        // lo que ya no se quiere ver.
        self.ultima = None;
        self.pendiente = false;
        self.ultimo_con_algo = None;
        self.recien_hecho = true;
        Ok(())
    }

    /// Pide que el siguiente fotograma sea completo.
    ///
    /// Lo necesita quien acaba de conectarse o quien perdio el hilo: sin un
    /// fotograma completo no hay nada que decodificar. Funciona tambien con la
    /// pantalla quieta, repitiendo la ultima captura, y no mas a menudo de lo
    /// que fija [`ENTRE_COMPLETOS`].
    pub const fn request_keyframe(&mut self) {
        self.completo_pedido = true;
    }

    /// Perfil de calidad en uso.
    #[must_use]
    pub const fn profile(&self) -> QualityProfile {
        self.profile
    }
}

/// Espera minima entre vueltas cuando la pantalla no cambia.
///
/// Sin un suelo el bucle giraria sin descanso preguntando "¿hay algo nuevo?":
/// el regulador no cuenta como capturado lo que no cambio, asi que la espera
/// que recomienda es cero. Dos milisegundos son medio millar de preguntas por
/// segundo, barato de sobra, y mantienen la respuesta viva en cuanto la
/// pantalla se mueve otra vez.
const ESPERA_MINIMA: Duration = Duration::from_millis(2);

/// Ordenes que la sesion puede dar al bombeo mientras corre.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ScreenCommand {
    /// Cambiar el perfil de calidad, y la escala para cuando nada se mueva.
    Quality(QualityProfile, u8),
    /// Capturar este monitor, mirando antes que monitores hay.
    Monitor(u8),
    /// Enviar un fotograma completo en la siguiente vuelta.
    Keyframe,
}

/// Lo que el bombeo entrega hacia la sesion.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ScreenOutput {
    /// Un fotograma codificado, listo para la pista de video.
    Frame {
        /// Flujo de bytes del codec.
        data: Vec<u8>,
        /// Cuando se capturo. De aqui sale su marca de tiempo en la red.
        captured_at: Instant,
        /// Si es completo, es decir, si no depende de los anteriores.
        keyframe: bool,
    },
    /// Una orden no se pudo aplicar. El bombeo sigue con lo que tenia.
    Refused {
        /// Motivo, para contestar a quien lo pidio.
        detail: String,
    },
    /// La captura se rompio: el bombeo ha terminado.
    Broken {
        /// Motivo, para el registro y para el otro extremo.
        detail: String,
    },
}

/// Lo que toca hacer despues de una vuelta del bombeo.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Step {
    /// Hay fotograma que enviar.
    Send(EncodedFrame),
    /// No hay nada: esperar esto antes de volver a intentarlo.
    Wait(Duration),
    /// Se acabo.
    Stop {
        /// Motivo.
        detail: String,
    },
}

impl ScreenPump {
    /// Da una vuelta y dice que hacer a continuacion.
    ///
    /// Es [`Self::tick`] mas la espera: cuando no hay nada que enviar, quien
    /// llama necesita saber cuanto puede dormir sin llegar tarde al siguiente
    /// fotograma.
    pub fn step(&mut self, now: Timestamp) -> Step {
        match self.tick(now) {
            Pumped::Frame(frame) => Step::Send(frame),
            Pumped::Nothing if self.falla_desde.is_some() => Step::Wait(ESPERA_TRAS_FALLO),
            Pumped::Nothing => Step::Wait(self.pacer.time_until_next(now).max(ESPERA_MINIMA)),
            Pumped::Broken { detail } => Step::Stop { detail },
        }
    }

    /// Aplica una orden de la sesion.
    ///
    /// # Errors
    ///
    /// Lo que devuelvan [`Self::set_quality`] o [`Self::select_monitor`]. En
    /// los dos casos el bombeo sigue capturando lo que capturaba.
    pub fn apply(&mut self, command: &ScreenCommand) -> Result<(), CaptureError> {
        match command {
            ScreenCommand::Quality(profile, quieta) => self.set_quality(profile, *quieta),
            ScreenCommand::Monitor(index) => self.select_monitor(*index),
            ScreenCommand::Keyframe => {
                self.request_keyframe();
                Ok(())
            }
        }
    }
}

/// Bombea la pantalla hasta que la sesion termina.
///
/// Esta funcion **bloquea el hilo**: capturar y codificar son trabajo de CPU y
/// no sueltan el hilo mientras duran. Se ejecuta en un hilo propio o en el
/// grupo de hilos de bloqueo, nunca en el bucle asincrono.
///
/// ## Las decisiones que se toman aqui
///
/// **Un fotograma codificado no se tira nunca.** En H.264 cada fotograma
/// normal se describe como la diferencia con los anteriores, asi que perder
/// uno estropea todos los que vengan detras hasta el siguiente completo. Si
/// la entrega va mas lenta que la captura, se espera: la espera frena el
/// ritmo, que es justo lo que hay que hacer, mientras tirar fotogramas
/// romperia la imagen.
///
/// **Las ordenes no esperan su turno.** La espera entre fotogramas se hace
/// escuchando el canal de ordenes, de modo que cambiar de monitor o pedir un
/// fotograma completo surte efecto enseguida (ver [`GRANO`]) y no al final.
///
/// **El reloj es monotono.** Se mide desde que empezo el bombeo con
/// [`Instant`], no con la hora del sistema: una correccion de hora (NTP,
/// cambio de zona) dejaria el ritmo parado o disparado si se midiera con ella.
///
/// **Se termina cuando se cierra cualquiera de los dos canales.** Soltar el
/// extremo de ordenes es la forma de parar el bombeo; que nadie recoja los
/// fotogramas significa que la sesion ya no existe.
pub fn run(
    mut pump: ScreenPump,
    commands: &mpsc::Receiver<ScreenCommand>,
    frames: &tokio::sync::mpsc::Sender<ScreenOutput>,
) {
    let inicio = Instant::now();
    let mut espera = Duration::ZERO;

    loop {
        // Las ordenes, primero: cambiar de monitor antes de capturar evita
        // entregar un fotograma de lo que ya no se quiere ver. La espera de la
        // vuelta anterior se cumple aqui mismo.
        match recoger(commands, espera) {
            Recogida::Orden(orden) => {
                espera = Duration::ZERO;
                if let Some(aviso) = atender(&mut pump, &orden)
                    && frames.blocking_send(aviso).is_err()
                {
                    return;
                }
                continue;
            }
            Recogida::Nada => {}
            Recogida::Cerrado => return,
        }

        let captured_at = Instant::now();
        let transcurrido = captured_at.duration_since(inicio).as_millis();
        let ahora = Timestamp(u64::try_from(transcurrido).unwrap_or(u64::MAX));
        match pump.step(ahora) {
            Step::Send(frame) => {
                espera = Duration::ZERO;
                let salida = ScreenOutput::Frame {
                    captured_at,
                    keyframe: frame.keyframe,
                    data: frame.data,
                };
                if frames.blocking_send(salida).is_err() {
                    return;
                }
            }
            Step::Wait(cuanto) => espera = cuanto,
            Step::Stop { detail } => {
                // El ultimo mensaje es el motivo: si nadie lo recoge, da igual,
                // porque la sesion ya no esta.
                let _ = frames.blocking_send(ScreenOutput::Broken { detail });
                return;
            }
        }
    }
}

/// Que trajo el canal de ordenes.
enum Recogida {
    /// Una orden que aplicar.
    Orden(ScreenCommand),
    /// Nada en el plazo dado.
    Nada,
    /// La sesion soltó el otro extremo.
    Cerrado,
}

/// Lo que Windows puede pasarse al esperar en un canal.
///
/// Su reloj avanza a saltos de 15,6 ms: pedir 2 ms en un canal son 16. Medido en el
/// PC del propietario, eso dejaba el video en 23 imagenes por segundo teniendo tiempo
/// de sobra para 30. `sleep` no lo sufre, porque usa un temporizador preciso.
const GRANO: Duration = Duration::from_millis(16);

/// Espera una orden como maximo `espera`, o mira sin esperar si es cero.
///
/// El ultimo tramo se duerme en lugar de esperar en el canal, por [`GRANO`]. Una
/// orden que llegue justo entonces se atiende al acabar: como mucho, 16 ms despues.
fn recoger(commands: &mpsc::Receiver<ScreenCommand>, espera: Duration) -> Recogida {
    let limite = Instant::now() + espera;
    if let Some(larga) = espera.checked_sub(GRANO).filter(|d| !d.is_zero()) {
        match commands.recv_timeout(larga) {
            Ok(orden) => return Recogida::Orden(orden),
            Err(mpsc::RecvTimeoutError::Timeout) => {}
            Err(mpsc::RecvTimeoutError::Disconnected) => return Recogida::Cerrado,
        }
    }
    let queda = limite.saturating_duration_since(Instant::now());
    if !queda.is_zero() {
        std::thread::sleep(queda);
    }
    match commands.try_recv() {
        Ok(orden) => Recogida::Orden(orden),
        Err(mpsc::TryRecvError::Empty) => Recogida::Nada,
        Err(mpsc::TryRecvError::Disconnected) => Recogida::Cerrado,
    }
}

/// Aplica una orden y devuelve que contestar, si hay algo que contestar.
fn atender(pump: &mut ScreenPump, command: &ScreenCommand) -> Option<ScreenOutput> {
    match pump.apply(command) {
        Ok(()) => None,
        Err(error) => Some(ScreenOutput::Refused {
            detail: error.to_string(),
        }),
    }
}

/// De donde sale el capturador, creado ya en el hilo que captura.
///
/// Existe por una razon muy concreta: el capturador de Windows guarda un
/// dispositivo Direct3D y objetos COM, que no se pueden mover de un hilo a
/// otro. Si el host lo creara y luego lo pasara al hilo de captura, el
/// programa no compilaria en Windows (y si se forzara, fallaria en ejecucion).
/// Asi que lo que viaja entre hilos es esta fuente, y el capturador nace ya
/// donde se va a usar.
///
/// Es tambien la costura por la que las pruebas meten un capturador falso sin
/// tocar nada del camino real.
pub trait CapturerSource: Send + Sync {
    /// Crea un capturador para una sesion.
    ///
    /// # Errors
    ///
    /// Lo que devuelva la plataforma al preparar la captura.
    fn create(&self) -> Result<Box<dyn ScreenCapturer>, CaptureError>;

    /// Los monitores que hay ahora mismo, o `None` si no se puede saber.
    ///
    /// Se pregunta cada poco durante la sesion: tiene que costar poco. Por omision no
    /// se sabe, y valen los que el host tenia al empezar.
    fn monitors(&self) -> Option<MonitorLayout> {
        None
    }
}

/// La fuente de verdad: el capturador de esta plataforma.
#[derive(Debug, Default, Clone, Copy)]
pub struct PlatformCapturers;

impl CapturerSource for PlatformCapturers {
    fn create(&self) -> Result<Box<dyn ScreenCapturer>, CaptureError> {
        nexus_capture::default_capturer()
    }

    fn monitors(&self) -> Option<MonitorLayout> {
        nexus_capture::enumerate_monitors().ok()
    }
}

/// Prepara el bombeo y lo mantiene hasta que la sesion termina.
///
/// Es lo que se ejecuta en el hilo de captura: crea el capturador alli (ver
/// [`CapturerSource`]), monta el bombeo y entra en [`run`].
///
/// Si no se puede ni empezar —no hay captura en esta plataforma, el monitor
/// desaparecio, el codificador no arranca— lo dice por el mismo canal y
/// termina. Quedarse callado dejaria al otro extremo esperando una pantalla
/// que no va a llegar nunca.
pub fn serve(
    source: &dyn CapturerSource,
    monitor: u8,
    profile: &QualityProfile,
    commands: &mpsc::Receiver<ScreenCommand>,
    frames: &tokio::sync::mpsc::Sender<ScreenOutput>,
) {
    let pump = match source
        .create()
        .and_then(|capturer| ScreenPump::new(capturer, monitor, profile))
    {
        Ok(pump) => pump,
        Err(error) => {
            let _ = frames.blocking_send(ScreenOutput::Broken {
                detail: format!("no se pudo empezar a capturar la pantalla: {error}"),
            });
            return;
        }
    };

    tracing::info!(
        capturador = pump.capturer.name(),
        codificador = pump.encoder.name(),
        monitor,
        "empieza el envio de la pantalla"
    );
    run(pump, commands, frames);
}

/// Tamano del monitor pedido.
fn size_of(layout: &MonitorLayout, index: u8) -> Result<(u32, u32), CaptureError> {
    layout
        .0
        .iter()
        .find(|m| m.index == index)
        .map(|m| (m.width, m.height))
        .ok_or(CaptureError::UnknownMonitor { index })
}

#[cfg(test)]
mod tests {
    use super::*;
    use nexus_capture::frame::PixelFormat;
    use nexus_core::monitor::MonitorInfo;
    use nexus_core::{QualityPreset, QualityProfile};
    use std::sync::{Arc, Mutex};

    const ANCHO: u32 = 320;
    const ALTO: u32 = 240;

    /// Lo que el capturador de prueba debe hacer en cada llamada.
    #[derive(Debug, Clone, Copy, PartialEq, Eq)]
    enum Respuesta {
        /// Entrega una pantalla.
        Pantalla,
        /// Dice que no hay nada nuevo.
        SinCambios,
        /// Falla.
        Fallo,
    }

    /// Capturador de prueba: entrega lo que se le diga, en orden.
    ///
    /// No captura nada. Existe porque capturar de verdad solo funciona en
    /// Windows, y lo que hay que comprobar aqui son las **decisiones** del
    /// bombeo, que no dependen de la plataforma.
    #[derive(Clone)]
    struct Guionizado {
        guion: Arc<Mutex<Vec<Respuesta>>>,
        /// Por omision cuando el guion se acaba.
        resto: Respuesta,
        monitores: MonitorLayout,
        seleccionado: Arc<Mutex<u8>>,
        capturas: Arc<Mutex<u32>>,
        /// Tamano real de la captura, si ya no es el que se enumero: es lo que
        /// pasa cuando alguien cambia la resolucion a mitad de sesion.
        forzado: Arc<Mutex<Option<(u32, u32)>>>,
    }

    impl Guionizado {
        fn nuevo(guion: Vec<Respuesta>, resto: Respuesta) -> Self {
            Self {
                guion: Arc::new(Mutex::new(guion)),
                resto,
                monitores: MonitorLayout(vec![
                    MonitorInfo {
                        index: 0,
                        name: "Principal".to_owned(),
                        width: ANCHO,
                        height: ALTO,
                        origin_x: 0,
                        origin_y: 0,
                        scale_percent: 100,
                        is_primary: true,
                        refresh_hz: Some(60),
                    },
                    MonitorInfo {
                        index: 1,
                        name: "Secundario".to_owned(),
                        width: 160,
                        height: 120,
                        origin_x: 320,
                        origin_y: 0,
                        scale_percent: 100,
                        is_primary: false,
                        refresh_hz: Some(60),
                    },
                ]),
                seleccionado: Arc::new(Mutex::new(0)),
                capturas: Arc::new(Mutex::new(0)),
                forzado: Arc::new(Mutex::new(None)),
            }
        }

        fn capturas(&self) -> u32 {
            *self.capturas.lock().expect("sin envenenar")
        }

        fn seleccionado(&self) -> u8 {
            *self.seleccionado.lock().expect("sin envenenar")
        }
    }

    impl ScreenCapturer for Guionizado {
        fn name(&self) -> &'static str {
            "guionizado"
        }

        fn enumerate_monitors(&self) -> Result<MonitorLayout, CaptureError> {
            Ok(self.monitores.clone())
        }

        fn select_monitor(&mut self, index: u8) -> Result<(), CaptureError> {
            if !self.monitores.0.iter().any(|m| m.index == index) {
                return Err(CaptureError::UnknownMonitor { index });
            }
            *self.seleccionado.lock().expect("sin envenenar") = index;
            Ok(())
        }

        fn capture_frame(&mut self, now: Timestamp) -> Result<Frame, CaptureError> {
            let siguiente = {
                let mut guion = self.guion.lock().expect("sin envenenar");
                if guion.is_empty() {
                    self.resto
                } else {
                    guion.remove(0)
                }
            };

            match siguiente {
                Respuesta::SinCambios => Err(CaptureError::WouldBlock),
                Respuesta::Fallo => Err(CaptureError::System("de prueba".to_owned())),
                Respuesta::Pantalla => {
                    let mut capturas = self.capturas.lock().expect("sin envenenar");
                    *capturas += 1;
                    let n = *capturas;
                    drop(capturas);

                    let indice = self.seleccionado();
                    let m = self
                        .monitores
                        .0
                        .iter()
                        .find(|m| m.index == indice)
                        .expect("el monitor existe");
                    let forzado = *self.forzado.lock().expect("sin envenenar");
                    let (ancho, alto) = forzado.unwrap_or((m.width, m.height));
                    Ok(pantalla(ancho, alto, n, now))
                }
            }
        }
    }

    /// Una imagen con aspecto de pantalla, distinta en cada captura.
    fn pantalla(width: u32, height: u32, n: u32, now: Timestamp) -> Frame {
        let stride = width as usize * 4;
        let mut data = vec![0_u8; stride * height as usize];
        for y in 0..height {
            for x in 0..width {
                let bloque = (x + n * 8) % 64 < 20 && y > height / 4;
                let color: [u8; 4] = if bloque {
                    [30, 30, 30, 255]
                } else {
                    [240, 240, 235, 255]
                };
                let p = y as usize * stride + x as usize * 4;
                data[p..p + 4].copy_from_slice(&color);
            }
        }
        Frame {
            width,
            height,
            format: PixelFormat::Bgra8,
            stride,
            data,
            captured_at: now,
            monitor_index: 0,
        }
    }

    fn perfil() -> QualityProfile {
        QualityProfile {
            scale_percent: 100,
            ..QualityProfile::from_preset(QualityPreset::Nitido)
        }
    }

    /// Avanza el reloj lo bastante para que el regulador deje capturar.
    fn instante(n: u64) -> Timestamp {
        Timestamp(1_000_000 + n * 1_000)
    }

    fn bombeo(capturer: Guionizado) -> ScreenPump {
        ScreenPump::new(Box::new(capturer), 0, &perfil()).expect("prepara el bombeo")
    }

    impl CapturerSource for Guionizado {
        fn create(&self) -> Result<Box<dyn ScreenCapturer>, CaptureError> {
            Ok(Box::new(self.clone()))
        }
    }

    #[test]
    fn el_primer_fotograma_sale_completo_y_se_puede_decodificar() {
        let mut pump = bombeo(Guionizado::nuevo(vec![], Respuesta::Pantalla));
        match pump.tick(instante(1)) {
            Pumped::Frame(f) => {
                assert!(f.keyframe, "el primero tiene que ser completo");
                assert!(!f.data.is_empty());
                assert_eq!((f.width, f.height), (ANCHO as usize, ALTO as usize));
            }
            otro => panic!("se esperaba un fotograma, llego {otro:?}"),
        }
        assert_eq!(pump.delivered(), 1);
    }

    #[test]
    fn una_pantalla_sin_cambios_no_produce_nada_y_no_es_un_fallo() {
        // No enviar nada es la mejor compresion que existe.
        let capturer = Guionizado::nuevo(vec![], Respuesta::SinCambios);
        let mut pump = bombeo(capturer.clone());
        for i in 0..5 {
            assert_eq!(pump.tick(instante(i)), Pumped::Nothing);
        }
        assert_eq!(capturer.capturas(), 0, "no deberia haber capturado nada");
        assert_eq!(pump.delivered(), 0);
    }

    #[test]
    fn unos_cuantos_fallos_seguidos_no_cortan_la_sesion() {
        // Cambiar la resolucion o bloquear la sesion produce unos pocos y se
        // recupera solo. Cortar por eso seria aparatoso.
        let guion = vec![Respuesta::Fallo; 5];
        let mut pump = bombeo(Guionizado::nuevo(guion, Respuesta::Pantalla));

        for i in 0..5 {
            assert_eq!(
                pump.tick(instante(i)),
                Pumped::Nothing,
                "el fallo {i} no deberia cortar nada"
            );
        }
        assert!(
            matches!(pump.tick(instante(6)), Pumped::Frame(_)),
            "despues tiene que recuperarse solo"
        );
    }

    #[test]
    fn fallar_siempre_se_dice_en_lugar_de_dejar_la_imagen_congelada() {
        // Seguir intentandolo en silencio dejaria al otro extremo mirando una
        // imagen congelada sin saber por que.
        let mut pump = bombeo(Guionizado::nuevo(vec![], Respuesta::Fallo));
        let paciencia = u64::try_from(PACIENCIA.as_millis()).expect("cabe");

        assert_eq!(pump.tick(Timestamp(1_000)), Pumped::Nothing);
        assert_eq!(
            pump.tick(Timestamp(1_000 + paciencia - 1)),
            Pumped::Nothing,
            "todavia esta dentro del plazo"
        );
        let Pumped::Broken { detail } = pump.tick(Timestamp(1_000 + paciencia)) else {
            panic!("tendria que haberse rendido y decirlo");
        };
        assert!(detail.contains("5 s fallando"), "motivo: {detail}");
    }

    #[test]
    fn la_paciencia_se_mide_en_tiempo_y_no_en_intentos() {
        // Contando intentos, treinta fallos eran sesenta milisegundos: menos de
        // lo que tarda Windows en cambiar de resolucion.
        let mut pump = bombeo(Guionizado::nuevo(vec![], Respuesta::Fallo));
        for ms in 0..1_000 {
            assert_eq!(pump.step(Timestamp(ms)), Step::Wait(ESPERA_TRAS_FALLO));
        }
    }

    #[test]
    fn una_captura_buena_vuelve_a_empezar_la_cuenta() {
        let mut guion = Vec::new();
        for _ in 0..5 {
            guion.extend([Respuesta::Fallo; 4]);
            guion.push(Respuesta::Pantalla);
        }
        let mut pump = bombeo(Guionizado::nuevo(guion, Respuesta::Pantalla));

        // Veinticinco segundos en total, pero nunca cinco seguidos.
        for i in 0..25 {
            assert!(
                !matches!(pump.tick(instante(i)), Pumped::Broken { .. }),
                "no deberia rendirse mientras se recupere de vez en cuando"
            );
        }
    }

    #[test]
    fn cambiar_la_resolucion_no_corta_el_envio() {
        let capturer = Guionizado::nuevo(vec![], Respuesta::Pantalla);
        let mut pump = bombeo(capturer.clone());
        pump.tick(instante(1));
        pump.tick(instante(2));

        *capturer.forzado.lock().expect("sin envenenar") = Some((640, 480));
        let Pumped::Frame(f) = pump.tick(instante(3)) else {
            panic!("un cambio de resolucion no es una rotura");
        };
        assert_eq!((f.width, f.height), (640, 480));
        assert!(f.keyframe, "con otro tamano hay que empezar de cero");
        assert!(matches!(pump.tick(instante(4)), Pumped::Frame(_)));
    }

    #[test]
    fn con_la_pantalla_quieta_tambien_se_atiende_un_fotograma_completo() {
        // Es el caso normal: quien pierde el hilo mira un escritorio que no se
        // mueve. Sin repetir la ultima captura no veria nada hasta que alguien
        // tocase el PC.
        let mut pump = bombeo(Guionizado::nuevo(
            vec![Respuesta::Pantalla],
            Respuesta::SinCambios,
        ));
        assert!(matches!(pump.tick(instante(1)), Pumped::Frame(_)));
        assert_eq!(pump.tick(instante(2)), Pumped::Nothing);

        pump.request_keyframe();
        let Pumped::Frame(f) = pump.tick(instante(3)) else {
            panic!("tenia que repetir la ultima captura");
        };
        assert!(f.keyframe);
        assert_eq!(pump.tick(instante(4)), Pumped::Nothing, "y solo una vez");
    }

    #[test]
    fn con_la_pantalla_quieta_la_calidad_nueva_se_ve() {
        let mut pump = bombeo(Guionizado::nuevo(
            vec![Respuesta::Pantalla],
            Respuesta::SinCambios,
        ));
        pump.tick(instante(1));
        pump.set_quality(&QualityProfile::from_preset(QualityPreset::Fluido), 60)
            .expect("cambia la calidad");
        let Pumped::Frame(f) = pump.tick(instante(2)) else {
            panic!("la calidad nueva tiene que verse sin tocar el PC");
        };
        assert_eq!(f.width, 192);
    }

    #[test]
    fn una_rafaga_de_peticiones_no_es_una_rafaga_de_fotogramas_completos() {
        let mut pump = bombeo(Guionizado::nuevo(vec![], Respuesta::Pantalla));
        let completos = (0..60)
            .filter(|i| {
                pump.request_keyframe();
                matches!(pump.tick(Timestamp(1_000 + i * 17)), Pumped::Frame(f) if f.keyframe)
            })
            .count();
        // Un segundo a uno cada 300 ms como mucho.
        assert!((2..=4).contains(&completos), "salieron {completos}");
    }

    /// Codificador que se salta los primeros fotogramas, como hace el de verdad
    /// cuando se pasaria de la tasa de bits.
    struct Saltador(u32);

    impl Encoder for Saltador {
        fn set_bitrate(&mut self, _: u32) -> bool {
            false
        }

        fn name(&self) -> &'static str {
            "saltador"
        }

        fn encode(&mut self, frame: &Frame) -> nexus_video::VideoResult<Option<EncodedFrame>> {
            if self.0 > 0 {
                self.0 -= 1;
                return Ok(None);
            }
            Ok(Some(EncodedFrame {
                data: vec![1],
                keyframe: false,
                width: frame.width as usize,
                height: frame.height as usize,
            }))
        }

        fn request_keyframe(&mut self) {}
    }

    #[test]
    fn el_ultimo_cambio_llega_aunque_el_codificador_se_lo_salte() {
        // Alguien escribe una letra y para. Si justo esa captura se salta, el
        // otro extremo se quedaria viendo el texto sin ella.
        let mut pump = bombeo(Guionizado::nuevo(
            vec![Respuesta::Pantalla],
            Respuesta::SinCambios,
        ));
        pump.encoder = Box::new(Saltador(2));
        assert_eq!(pump.tick(instante(1)), Pumped::Nothing);
        assert_eq!(pump.tick(instante(2)), Pumped::Nothing);
        assert!(matches!(pump.tick(instante(3)), Pumped::Frame(_)));
        assert_eq!(pump.tick(instante(4)), Pumped::Nothing);
    }

    /// Codificador que da fotogramas del tamano que se le diga, y vacios despues.
    struct DePeso(Vec<usize>);

    impl Encoder for DePeso {
        fn set_bitrate(&mut self, _: u32) -> bool {
            true
        }

        fn name(&self) -> &'static str {
            "de peso"
        }

        fn encode(&mut self, frame: &Frame) -> nexus_video::VideoResult<Option<EncodedFrame>> {
            let peso = if self.0.is_empty() {
                18
            } else {
                self.0.remove(0)
            };
            Ok(Some(EncodedFrame {
                data: vec![1; peso],
                keyframe: false,
                width: frame.width as usize,
                height: frame.height as usize,
            }))
        }

        fn request_keyframe(&mut self) {}
    }

    /// Los milisegundos en los que sale algo en los diez segundos que siguen a una
    /// unica captura, con un codificador que da esos tamanos.
    fn salidas_tras_una_captura(pesos: &[usize]) -> Vec<u64> {
        let mut pump = bombeo(Guionizado::nuevo(
            vec![Respuesta::Pantalla],
            Respuesta::SinCambios,
        ));
        pump.encoder = Box::new(DePeso(pesos.to_vec()));
        (0..10_000)
            .step_by(5)
            .filter(|ms| matches!(pump.tick(Timestamp(1_000_000 + ms)), Pumped::Frame(_)))
            .collect()
    }

    #[test]
    fn al_pararse_la_pantalla_la_imagen_se_afina_y_luego_no_se_envia_nada() {
        let salidas = salidas_tras_una_captura(&[90_000, 18, 18, 40_000]);
        assert_eq!(salidas[0], 0);
        assert!(salidas[1] >= 100, "un video a 24 no debe salir dos veces");
        assert!(salidas.len() > 20, "tiene que dar tiempo a que mejore");
        let ultima = *salidas.last().expect("hay");
        assert!(
            (2_000..3_000).contains(&ultima),
            "lo ultimo salio a los {ultima} ms"
        );
    }

    #[test]
    fn un_cambio_pequeno_no_se_repite() {
        // El cursor de un texto parpadea dos veces por segundo: repetir la pantalla
        // entera cada vez seria no parar nunca.
        assert_eq!(salidas_tras_una_captura(&[300]), [0]);
    }

    #[test]
    fn quieta_va_entera_y_solo_se_reduce_si_lo_que_se_mueve_no_cabe() {
        let capturer = Guionizado::nuevo(vec![Respuesta::Pantalla], Respuesta::SinCambios);
        let mut pump = bombeo(capturer.clone());
        let con_poca_red = QualityProfile {
            target_bitrate_kbps: 1_000,
            scale_percent: 60,
            ..perfil()
        };
        pump.set_quality(&con_poca_red, 100).expect("cambia");
        let mut ahora = 0;
        let mut anchos = |pump: &mut ScreenPump, ms: u64| {
            let desde = ahora;
            ahora += ms;
            (desde..ahora)
                .step_by(5)
                .filter_map(|t| match pump.tick(Timestamp(t)) {
                    Pumped::Frame(f) => Some((f.width, f.keyframe)),
                    _ => None,
                })
                .collect::<Vec<_>>()
        };
        let cambia = || {
            capturer
                .guion
                .lock()
                .expect("sano")
                .push(Respuesta::Pantalla);
        };

        assert_eq!(anchos(&mut pump, 900), [(192, true)]);
        assert_eq!(anchos(&mut pump, 900), [(320, true)], "quieta, entera");

        cambia();
        pump.encoder = Box::new(DePeso(vec![300]));
        assert_eq!(anchos(&mut pump, 900), [(320, false)], "eso cabe de sobra");

        // Que la red cambie no se nota: ya se esta viendo entera.
        let peor = QualityProfile {
            scale_percent: 50,
            ..con_poca_red
        };
        pump.set_quality(&peor, 100).expect("cambia");
        assert_eq!(anchos(&mut pump, 900), []);

        cambia();
        pump.encoder = Box::new(DePeso(vec![200_000]));
        assert_eq!(
            anchos(&mut pump, 900),
            [(160, true)],
            "lo que no cabe no se envia: sale ya reducida"
        );
        assert_eq!(anchos(&mut pump, 900), [(320, true)]);
    }

    #[test]
    fn si_la_red_baja_mientras_se_mueve_se_reduce_en_el_acto() {
        let capturer = Guionizado::nuevo(vec![Respuesta::Pantalla], Respuesta::SinCambios);
        let mut pump = bombeo(capturer.clone());
        for ms in (0..3_000).step_by(5) {
            pump.tick(Timestamp(ms));
        }
        // Cabe de sobra, pero ya no esta quieta.
        capturer
            .guion
            .lock()
            .expect("sano")
            .push(Respuesta::Pantalla);
        pump.encoder = Box::new(DePeso(vec![5_000]));
        assert!(matches!(pump.tick(Timestamp(3_000)), Pumped::Frame(_)));

        let poca = QualityProfile {
            scale_percent: 50,
            ..perfil()
        };
        pump.set_quality(&poca, 100).expect("cambia");
        let Pumped::Frame(f) = pump.tick(Timestamp(3_050)) else {
            panic!("la calidad nueva tiene que verse");
        };
        assert_eq!(f.width, 160);
    }

    #[test]
    fn cambiar_de_calidad_cambia_el_tamano_que_se_envia() {
        let mut pump = bombeo(Guionizado::nuevo(vec![], Respuesta::Pantalla));
        let Pumped::Frame(antes) = pump.tick(instante(1)) else {
            panic!("se esperaba un fotograma");
        };
        assert_eq!(antes.width, ANCHO as usize);

        let fluido = QualityProfile::from_preset(QualityPreset::Fluido);
        pump.set_quality(&fluido, 60).expect("cambia la calidad");
        assert_eq!(pump.profile().scale_percent, 60);

        let Pumped::Frame(despues) = pump.tick(instante(2)) else {
            panic!("se esperaba un fotograma");
        };
        assert_eq!(despues.width, 192, "320 al 60 % son 192");
        assert!(
            despues.keyframe,
            "tras cambiar el tamano hace falta uno completo: lo nuevo no se \
             puede decodificar a partir de lo viejo"
        );
    }

    #[test]
    fn cambiar_solo_la_tasa_no_obliga_a_un_fotograma_completo() {
        let mut pump = bombeo(Guionizado::nuevo(vec![], Respuesta::Pantalla));
        pump.tick(instante(1));

        let apretado = QualityProfile {
            target_bitrate_kbps: 2_000,
            ..perfil()
        };
        pump.set_quality(&apretado, 100).expect("cambia la tasa");
        assert_eq!(pump.profile(), apretado);

        let Pumped::Frame(f) = pump.tick(instante(2)) else {
            panic!("se esperaba un fotograma");
        };
        assert!(!f.keyframe, "seria gastar justo cuando la red va justa");
    }

    #[test]
    fn cambiar_de_monitor_cambia_lo_que_se_captura() {
        let capturer = Guionizado::nuevo(vec![], Respuesta::Pantalla);
        let mut pump = bombeo(capturer.clone());
        assert_eq!(pump.monitor(), 0);

        pump.select_monitor(1).expect("cambia de monitor");
        assert_eq!(pump.monitor(), 1);
        assert_eq!(capturer.seleccionado(), 1);

        let Pumped::Frame(f) = pump.tick(instante(1)) else {
            panic!("se esperaba un fotograma");
        };
        assert_eq!((f.width, f.height), (160, 120), "el del segundo monitor");
    }

    #[test]
    fn al_cambiar_las_pantallas_se_mira_otra_vez_cuales_hay() {
        let todas = Guionizado::nuevo(vec![], Respuesta::Pantalla).monitores;
        let ahora = Arc::new(Mutex::new(todas.clone()));
        let sintetico = nexus_capture::SyntheticCapturer::following(Arc::clone(&ahora));
        let mut pump = ScreenPump::new(Box::new(sintetico), 0, &perfil()).expect("prepara");
        assert!(matches!(pump.tick(instante(1)), Pumped::Frame(f) if f.width == ANCHO as usize));

        // Se quita la que se veia, y la otra pasa a ser la numero cero. Hasta que se
        // le dice, no llega nada; despues llega la otra, con el mismo numero.
        let otra = MonitorInfo {
            index: 0,
            ..todas.0[1].clone()
        };
        *ahora.lock().expect("sin envenenar") = MonitorLayout(vec![otra]);
        assert_eq!(pump.tick(instante(2)), Pumped::Nothing);
        pump.apply(&ScreenCommand::Monitor(0)).expect("la mira");
        let Pumped::Frame(f) = pump.tick(instante(3)) else {
            panic!("se esperaba un fotograma");
        };
        assert_eq!((f.width, f.height, f.keyframe), (160, 120, true));
    }

    #[test]
    fn un_monitor_que_no_existe_no_rompe_lo_que_se_estaba_viendo() {
        let capturer = Guionizado::nuevo(vec![], Respuesta::Pantalla);
        let mut pump = bombeo(capturer.clone());

        assert!(matches!(
            pump.select_monitor(9).unwrap_err(),
            CaptureError::UnknownMonitor { index: 9 }
        ));
        assert_eq!(pump.monitor(), 0, "se sigue capturando el de antes");
        assert_eq!(capturer.seleccionado(), 0);

        let Pumped::Frame(f) = pump.tick(instante(1)) else {
            panic!("la sesion tiene que seguir funcionando");
        };
        assert_eq!(f.width, ANCHO as usize);
    }

    #[test]
    fn se_puede_pedir_un_fotograma_completo() {
        // Lo necesita quien acaba de conectarse: sin uno completo no hay nada
        // que decodificar.
        let mut pump = bombeo(Guionizado::nuevo(vec![], Respuesta::Pantalla));
        pump.tick(instante(1));
        pump.tick(instante(2));

        pump.request_keyframe();
        let Pumped::Frame(f) = pump.tick(instante(3)) else {
            panic!("se esperaba un fotograma");
        };
        assert!(f.keyframe, "tras pedirlo tiene que ser completo");
    }

    #[test]
    fn no_se_captura_mas_deprisa_de_lo_que_pide_el_perfil() {
        // Capturar mas deprisa de lo que se envia solo gasta CPU para tirar
        // el resultado.
        let capturer = Guionizado::nuevo(vec![], Respuesta::Pantalla);
        let mut pump = bombeo(capturer.clone());

        // Mismo instante muchas veces: solo la primera puede capturar.
        let ahora = instante(1);
        for _ in 0..10 {
            pump.tick(ahora);
        }
        assert_eq!(
            capturer.capturas(),
            1,
            "en el mismo instante solo cabe una captura"
        );
    }

    #[test]
    fn un_monitor_inexistente_no_abre_bombeo() {
        let capturer = Guionizado::nuevo(vec![], Respuesta::Pantalla);
        assert!(matches!(
            ScreenPump::new(Box::new(capturer), 9, &perfil()).unwrap_err(),
            CaptureError::UnknownMonitor { index: 9 }
        ));
    }

    /// Espera la siguiente salida del bombeo, o falla en lugar de colgarse.
    async fn siguiente(
        recibe: &mut tokio::sync::mpsc::Receiver<ScreenOutput>,
    ) -> Option<ScreenOutput> {
        tokio::time::timeout(PACIENCIA * 3, recibe.recv())
            .await
            .expect("el bombeo se quedo callado")
    }

    /// Pone el bombeo en un hilo propio, como lo hace la sesion de verdad.
    ///
    /// El bombeo se crea **dentro** del hilo, por el mismo camino que recorre
    /// el host: el capturador de Windows no se puede mover de un hilo a otro.
    fn arrancar(
        capturer: Guionizado,
        monitor: u8,
    ) -> (
        mpsc::Sender<ScreenCommand>,
        tokio::sync::mpsc::Receiver<ScreenOutput>,
        std::thread::JoinHandle<()>,
    ) {
        let (ordenes, recibe_ordenes) = mpsc::channel();
        let (envia, recibe) = tokio::sync::mpsc::channel(1);
        let hilo = std::thread::spawn(move || {
            serve(&capturer, monitor, &perfil(), &recibe_ordenes, &envia);
        });
        (ordenes, recibe, hilo)
    }

    /// Espera a que el hilo termine, o falla en lugar de colgarse.
    async fn termina(hilo: std::thread::JoinHandle<()>) {
        for _ in 0..50 {
            if hilo.is_finished() {
                hilo.join().expect("el hilo no entro en panico");
                return;
            }
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
        panic!("el bombeo no termino");
    }

    #[tokio::test]
    async fn el_bucle_entrega_fotogramas_hasta_que_se_suelta_el_mando() {
        let (ordenes, mut recibe, hilo) =
            arrancar(Guionizado::nuevo(vec![], Respuesta::Pantalla), 0);

        let mut anterior = None;
        for i in 0..3 {
            match siguiente(&mut recibe).await {
                Some(ScreenOutput::Frame {
                    data, captured_at, ..
                }) => {
                    assert!(!data.is_empty(), "el fotograma {i} llego vacio");
                    assert!(
                        anterior.is_none_or(|a| captured_at > a),
                        "cada fotograma lleva su propio instante"
                    );
                    anterior = Some(captured_at);
                }
                otro => panic!("se esperaba un fotograma, llego {otro:?}"),
            }
        }

        // Soltar el mando es como se para el bombeo.
        drop(ordenes);
        while siguiente(&mut recibe).await.is_some() {}
        termina(hilo).await;
    }

    #[tokio::test]
    async fn ningun_fotograma_codificado_se_tira_cuando_la_entrega_va_lenta() {
        // En H.264 cada fotograma normal es la diferencia con los anteriores:
        // tirar uno estropea los que vengan detras. Si la entrega va lenta hay
        // que esperar, no descartar.
        let capturer = Guionizado::nuevo(vec![], Respuesta::Pantalla);
        let (ordenes, mut recibe, hilo) = arrancar(capturer.clone(), 0);

        // Nadie recoge durante un rato.
        tokio::time::sleep(Duration::from_millis(250)).await;
        let capturadas = capturer.capturas();
        drop(ordenes);

        let mut recibidos = 0_u32;
        while let Some(salida) = siguiente(&mut recibe).await {
            if matches!(salida, ScreenOutput::Frame { .. }) {
                recibidos += 1;
            }
        }
        termina(hilo).await;

        assert!(recibidos >= 1, "no llego ningun fotograma");
        // El margen no es por si se pierde alguno: es porque uno puede ir en
        // vuelo y porque el codificador puede decidir que de algun fotograma
        // no hacia falta enviar nada. Tirar fotogramas de verdad se pasa de
        // aqui con mucho: medido, quince capturados y uno entregado.
        assert!(
            capturadas <= recibidos + 3,
            "se capturaron {capturadas} y solo llegaron {recibidos}: se estan \
             tirando fotogramas por el camino"
        );
    }

    #[test]
    fn las_esperas_cortas_duran_lo_que_se_pide() {
        // Solo puede fallar en Windows, que es donde paso: alli esperar 6 ms en un
        // canal dura 16, y el video se quedaba en 23 imagenes por segundo.
        let (_mando, ordenes) = mpsc::channel();
        for pedida in [6, 24].map(Duration::from_millis) {
            let mut medidas: Vec<_> = (0..15)
                .map(|_| {
                    let antes = Instant::now();
                    assert!(matches!(recoger(&ordenes, pedida), Recogida::Nada));
                    antes.elapsed()
                })
                .collect();
            medidas.sort();
            let normal = medidas[medidas.len() / 2];
            assert!(normal >= pedida, "{normal:?} por {pedida:?}");
            assert!(
                normal < pedida + Duration::from_millis(5),
                "{normal:?} por {pedida:?}"
            );
        }
    }

    #[test]
    fn una_orden_no_espera_al_siguiente_fotograma() {
        let (mando, ordenes) = mpsc::channel();
        let hilo = std::thread::spawn(move || {
            std::thread::sleep(Duration::from_millis(20));
            mando.send(ScreenCommand::Keyframe).expect("escucha");
            std::thread::sleep(Duration::from_millis(900));
        });
        let antes = Instant::now();
        let recogida = recoger(&ordenes, Duration::from_millis(800));
        assert!(matches!(recogida, Recogida::Orden(ScreenCommand::Keyframe)));
        assert!(antes.elapsed() < Duration::from_millis(400));
        hilo.join().expect("termina");
    }

    #[tokio::test]
    async fn una_orden_imposible_se_contesta_y_el_bombeo_sigue() {
        let capturer = Guionizado::nuevo(vec![], Respuesta::Pantalla);
        let (ordenes, recibe_ordenes) = mpsc::channel();
        // La orden va antes de arrancar para que sea lo primero que se atienda.
        ordenes
            .send(ScreenCommand::Monitor(9))
            .expect("la orden entra en la cola");

        let (envia, mut recibe) = tokio::sync::mpsc::channel(1);
        let fuente = capturer.clone();
        let hilo = std::thread::spawn(move || {
            serve(&fuente, 0, &perfil(), &recibe_ordenes, &envia);
        });

        match siguiente(&mut recibe).await {
            Some(ScreenOutput::Refused { detail }) => {
                assert!(
                    detail.contains('9'),
                    "el motivo tiene que decir cual: {detail}"
                );
            }
            otro => panic!("se esperaba un rechazo, llego {otro:?}"),
        }
        assert!(
            matches!(
                siguiente(&mut recibe).await,
                Some(ScreenOutput::Frame { .. })
            ),
            "la sesion tiene que seguir viendo la pantalla"
        );
        assert_eq!(
            capturer.seleccionado(),
            0,
            "se sigue capturando el de antes"
        );

        drop(ordenes);
        while siguiente(&mut recibe).await.is_some() {}
        termina(hilo).await;
    }

    #[tokio::test]
    async fn pedir_un_fotograma_completo_surte_efecto_en_el_bucle() {
        let (ordenes, mut recibe, hilo) =
            arrancar(Guionizado::nuevo(vec![], Respuesta::Pantalla), 0);

        // El primero siempre es completo; lo que se comprueba es el segundo.
        assert!(matches!(
            siguiente(&mut recibe).await,
            Some(ScreenOutput::Frame { keyframe: true, .. })
        ));
        ordenes
            .send(ScreenCommand::Keyframe)
            .expect("el bombeo escucha");

        let mut completo = false;
        for _ in 0..60 {
            if let Some(ScreenOutput::Frame { keyframe: true, .. }) = siguiente(&mut recibe).await {
                completo = true;
                break;
            }
        }
        assert!(completo, "tras pedirlo tiene que llegar uno completo");

        drop(ordenes);
        while siguiente(&mut recibe).await.is_some() {}
        termina(hilo).await;
    }

    #[tokio::test]
    async fn la_rotura_se_anuncia_antes_de_terminar() {
        // Terminar en silencio dejaria al otro extremo mirando una imagen
        // congelada sin saber por que.
        let (_ordenes, mut recibe, hilo) = arrancar(Guionizado::nuevo(vec![], Respuesta::Fallo), 0);

        match siguiente(&mut recibe).await {
            Some(ScreenOutput::Broken { detail }) => {
                assert!(detail.contains("fallando"), "motivo: {detail}");
            }
            otro => panic!("se esperaba el aviso de rotura, llego {otro:?}"),
        }
        assert!(
            siguiente(&mut recibe).await.is_none(),
            "despues de romperse no hay nada mas"
        );
        termina(hilo).await;
    }

    #[tokio::test]
    async fn si_nadie_recoge_los_fotogramas_el_bombeo_termina() {
        // Que nadie recoja significa que la sesion ya no existe: seguir
        // capturando seria gastar CPU para nada.
        let (_ordenes, recibe, hilo) = arrancar(Guionizado::nuevo(vec![], Respuesta::Pantalla), 0);
        drop(recibe);
        termina(hilo).await;
    }

    #[tokio::test]
    async fn si_no_se_puede_ni_empezar_se_dice_por_el_mismo_canal() {
        // Un host sin captura, o con un monitor que ya no existe, tiene que
        // decirlo en lugar de quedarse callado: el otro extremo estaria
        // esperando una pantalla que no va a llegar nunca.
        let (_ordenes, mut recibe, hilo) =
            arrancar(Guionizado::nuevo(vec![], Respuesta::Pantalla), 9);

        match siguiente(&mut recibe).await {
            Some(ScreenOutput::Broken { detail }) => assert!(
                detail.contains("no se pudo empezar"),
                "el motivo tiene que explicarse: {detail}"
            ),
            otro => panic!("se esperaba el aviso, llego {otro:?}"),
        }
        assert!(siguiente(&mut recibe).await.is_none());
        termina(hilo).await;
    }

    #[test]
    fn la_espera_entre_vueltas_nunca_es_cero() {
        // Una espera de cero convertiria el bucle en una rueda de hamster.
        let mut pump = bombeo(Guionizado::nuevo(vec![], Respuesta::SinCambios));
        for i in 0..5 {
            match pump.step(instante(i)) {
                Step::Wait(espera) => assert!(
                    espera >= ESPERA_MINIMA,
                    "la espera {espera:?} dejaria el bucle girando en vacio"
                ),
                otro => panic!("se esperaba una espera, llego {otro:?}"),
            }
        }
    }
}
