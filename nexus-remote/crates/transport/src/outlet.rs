//! Por donde sale el video: al ritmo que cabe, y sin repetir lo que no sirve.
//!
//! Con la red justa, quien recibe echa en falta paquetes y los pide. Mientras llegan
//! los vuelve a pedir, y contestar a cada peticion llena la linea de repetidos: medido
//! a 1 Mbps, la imagen no volvia a moverse. Aqui se corta eso:
//!
//! - Lo que no cabe **espera aqui** en vez de perderse por el camino.
//! - Un paquete que ya esta en camino **no se repite**.
//! - Un fotograma completo **tira lo anterior** que siguiera esperando, que ya no hace
//!   falta para nada.
//! - Quien captura **se entera** de que hay cola, y captura menos.

use std::collections::{HashMap, VecDeque};
use std::sync::Arc;
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{Duration, Instant};

use rtc::interceptor::{Attribute, Interceptor, Pacer, Packet, StreamInfo, TaggedPacket};
use rtc::sansio::Protocol;
use rtc::shared::error::Error;
use rtc::shared::marshal::MarshalSize;
use tokio::sync::Notify;

use crate::bandwidth::TOPE;
use crate::peer::SOUND_PAYLOAD_TYPE;

/// Cola con la que ya no conviene capturar mas.
const COLA_DE_SOBRA: Duration = Duration::from_millis(50);
/// Lo que se espera como mucho a que baje. Si la red no se mueve, se sigue.
const PACIENCIA: Duration = Duration::from_secs(2);
/// Margen sobre la ida y vuelta antes de dar un paquete repetido por perdido.
const MARGEN: Duration = Duration::from_millis(20);
/// Repetidos que se recuerdan.
const MEMORIA: usize = 4_096;

/// Lo que la salida, el medidor y quien captura saben unos de otros.
#[derive(Debug, Default)]
pub(crate) struct Traffic {
    /// Lo que tardaria en salir lo que espera, en microsegundos.
    cola: AtomicU64,
    /// Ida y vuelta mas reciente, en microsegundos.
    ida_y_vuelta: AtomicU64,
    /// Fotogramas que se han mandado, y los que ya han llegado a la salida. Entre una
    /// cosa y otra no estan en la cola, pero van de camino a ella.
    mandados: AtomicU64,
    en_salida: AtomicU64,
    baja: Notify,
}

fn micros(d: Duration) -> u64 {
    u64::try_from(d.as_micros()).unwrap_or(u64::MAX)
}

impl Traffic {
    pub(crate) fn round_trip(&self, tarda: Duration) {
        self.ida_y_vuelta.store(micros(tarda), Ordering::Relaxed);
    }

    /// Se va a mandar un fotograma.
    pub(crate) fn sending(&self) {
        self.mandados.fetch_add(1, Ordering::Relaxed);
    }

    /// Al final no se mando.
    pub(crate) fn not_sent(&self) {
        self.mandados.fetch_sub(1, Ordering::Relaxed);
    }

    fn despejada(&self) -> bool {
        self.en_salida.load(Ordering::Relaxed) >= self.mandados.load(Ordering::Relaxed)
            && self.cola.load(Ordering::Relaxed) <= micros(COLA_DE_SOBRA)
    }

    /// Espera a que lo pendiente haya salido casi todo.
    pub(crate) async fn room(&self) {
        let hueco = async {
            loop {
                let aviso = self.baja.notified();
                if self.despejada() {
                    return;
                }
                aviso.await;
            }
        };
        if tokio::time::timeout(PACIENCIA, hueco).await.is_err() {
            // Si alguno se perdio antes de llegar a la salida, no se le espera mas.
            let mandados = self.mandados.load(Ordering::Relaxed);
            self.en_salida.store(mandados, Ordering::Relaxed);
        }
    }
}

/// La salida, puesta entre lo que se genera y lo que se numera.
pub(crate) struct Outlet {
    ritmo: Pacer,
    trafico: Arc<Traffic>,
    /// Los que faltan al otro lado, que van antes: sin ellos no se ve lo siguiente.
    repetidos: VecDeque<(u16, TaggedPacket)>,
    nuevos: VecDeque<TaggedPacket>,
    bits: f64,
    /// Repetidos que esperan (`None`) o cuando salieron.
    en_camino: HashMap<u16, Option<Instant>>,
    /// Identificador del video y primer paquete del ultimo fotograma completo.
    completo: Option<(u32, u16)>,
    salientes: VecDeque<TaggedPacket>,
    entrantes: VecDeque<TaggedPacket>,
}

impl Outlet {
    pub(crate) fn new(trafico: Arc<Traffic>) -> Self {
        Self {
            ritmo: Pacer::new(TOPE),
            trafico,
            repetidos: VecDeque::new(),
            nuevos: VecDeque::new(),
            bits: 0.0,
            en_camino: HashMap::new(),
            completo: None,
            salientes: VecDeque::new(),
            entrantes: VecDeque::new(),
        }
    }

    /// Guarda un paquete repetido, si todavia sirve y no esta ya en camino.
    fn repetir(&mut self, msg: TaggedPacket) {
        let Some(numero) = self.numero_original(&msg) else {
            return;
        };
        let viejo = self
            .completo
            .is_some_and(|(_, desde)| (1..0x8000).contains(&desde.wrapping_sub(numero)));
        let tarda =
            Duration::from_micros(self.trafico.ida_y_vuelta.load(Ordering::Relaxed)) + MARGEN;
        let en_camino = match self.en_camino.get(&numero) {
            Some(None) => true,
            Some(Some(salio)) => msg.now.saturating_duration_since(*salio) < tarda,
            None => false,
        };
        if viejo || en_camino {
            return;
        }
        if self.en_camino.len() >= MEMORIA {
            self.en_camino.retain(|_, salio| salio.is_none());
        }
        self.en_camino.insert(numero, None);
        self.bits += bits_de(&msg);
        self.repetidos.push_back((numero, msg));
    }

    /// Que paquete del video repite este.
    fn numero_original(&self, msg: &TaggedPacket) -> Option<u16> {
        let Packet::Rtp(rtp) = &msg.message.packet else {
            return None;
        };
        // Si van por su propio flujo, el numero original son los dos primeros bytes.
        if self
            .completo
            .is_some_and(|(video, _)| video != rtp.header.ssrc)
        {
            let primeros = rtp.payload.get(..2)?;
            return Some(u16::from_be_bytes([primeros[0], primeros[1]]));
        }
        Some(rtp.header.sequence_number)
    }

    fn guardar(&mut self, msg: TaggedPacket) {
        if let Packet::Rtp(rtp) = &msg.message.packet
            && empieza_un_completo(&rtp.payload)
        {
            self.completo = Some((rtp.header.ssrc, rtp.header.sequence_number));
            self.repetidos.clear();
            self.nuevos.clear();
            self.en_camino.clear();
            self.bits = 0.0;
        }
        if let Packet::Rtp(rtp) = &msg.message.packet
            && rtp.header.marker
        {
            self.trafico.en_salida.fetch_add(1, Ordering::Relaxed);
        }
        self.bits += bits_de(&msg);
        self.nuevos.push_back(msg);
    }

    fn primero(&self) -> Option<&TaggedPacket> {
        self.repetidos
            .front()
            .map(|(_, msg)| msg)
            .or_else(|| self.nuevos.front())
    }

    fn contar(&self) {
        let segundos = (self.bits / self.ritmo.target_bitrate().max(1.0)).max(0.0);
        self.trafico.cola.store(
            micros(Duration::try_from_secs_f64(segundos).unwrap_or(PACIENCIA)),
            Ordering::Relaxed,
        );
        self.trafico.baja.notify_waiters();
    }
}

/// Si aqui empieza un fotograma completo: van precedidos de su cabecera (SPS), sola o
/// en un paquete agrupado con la otra.
fn empieza_un_completo(carga: &[u8]) -> bool {
    carga.first().is_some_and(|b| matches!(b & 0x1f, 7 | 24))
}

fn bits_de(msg: &TaggedPacket) -> f64 {
    match &msg.message.packet {
        Packet::Rtp(rtp) => (rtp.marshal_size() * 8) as f64,
        _ => 0.0,
    }
}

impl Protocol<TaggedPacket, TaggedPacket, ()> for Outlet {
    type Rout = TaggedPacket;
    type Wout = TaggedPacket;
    type Eout = ();
    type Error = Error;
    type Time = Instant;

    fn handle_read(&mut self, msg: TaggedPacket) -> Result<(), Self::Error> {
        // El medidor va antes y deja aqui el ritmo nuevo cuando cambia.
        if let Some(Attribute::TargetBitrateChanged { bits_per_second }) =
            msg.message.get(&Attribute::TargetBitrateChanged {
                bits_per_second: 0.0,
            })
        {
            self.ritmo.set_target_bitrate(*bits_per_second);
            self.contar();
        }
        self.entrantes.push_back(msg);
        Ok(())
    }

    fn poll_read(&mut self) -> Option<Self::Rout> {
        self.entrantes.pop_front()
    }

    fn handle_write(&mut self, msg: TaggedPacket) -> Result<(), Self::Error> {
        // Ni los avisos ni el sonido esperan: solo sirven recientes, y ocupan muy poco.
        let espera = matches!(&msg.message.packet, Packet::Rtp(rtp)
            if rtp.header.payload_type != SOUND_PAYLOAD_TYPE);
        if !espera {
            self.salientes.push_back(msg);
            return Ok(());
        }
        self.ritmo.refill(msg.now);
        if msg.message.has(&Attribute::Retransmission) {
            self.repetir(msg);
        } else {
            self.guardar(msg);
        }
        self.contar();
        Ok(())
    }

    fn poll_write(&mut self) -> Option<Self::Wout> {
        self.salientes.pop_front()
    }

    fn handle_timeout(&mut self, now: Instant) -> Result<(), Self::Error> {
        self.ritmo.refill(now);
        let mut salio = false;
        while let Some(bits) = self.primero().map(bits_de) {
            if !self.ritmo.can_release(bits) {
                break;
            }
            let mut msg = match self.repetidos.pop_front() {
                Some((numero, msg)) => {
                    self.en_camino.insert(numero, Some(now));
                    msg
                }
                None => match self.nuevos.pop_front() {
                    Some(msg) => msg,
                    None => break,
                },
            };
            self.ritmo.consume(bits);
            self.bits = (self.bits - bits).max(0.0);
            // Sale ahora: la espera de aqui no es retraso de la red.
            msg.now = now;
            self.salientes.push_back(msg);
            salio = true;
        }
        if salio {
            self.contar();
        }
        Ok(())
    }

    fn poll_timeout(&mut self) -> Option<Self::Time> {
        self.ritmo.releasable_at(bits_de(self.primero()?))
    }
}

impl Interceptor for Outlet {
    fn bind_local_stream(&mut self, _info: &StreamInfo) {}
    fn unbind_local_stream(&mut self, _info: &StreamInfo) {}
    fn bind_remote_stream(&mut self, _info: &StreamInfo) {}
    fn unbind_remote_stream(&mut self, _info: &StreamInfo) {}
}

#[cfg(test)]
mod tests {
    use super::*;
    use rtc::interceptor::AttributedPacket;
    use rtc::rtp;
    use rtc::shared::TransportContext;

    const VIDEO: u32 = 1;
    const NORMAL: u8 = 1;
    const CABECERA: u8 = 24;

    struct Prueba {
        salida: Outlet,
        trafico: Arc<Traffic>,
        inicio: Instant,
    }

    impl Prueba {
        fn a(bps: f64) -> Self {
            let trafico = Arc::new(Traffic::default());
            let mut salida = Outlet::new(Arc::clone(&trafico));
            salida.ritmo.set_target_bitrate(bps);
            Self {
                salida,
                trafico,
                inicio: Instant::now(),
            }
        }

        fn paquete(&self, ms: u64, ssrc: u32, numero: u16, carga: Vec<u8>) -> TaggedPacket {
            let mut paquete = rtp::Packet::default();
            paquete.header.ssrc = ssrc;
            paquete.header.sequence_number = numero;
            paquete.payload = carga.into();
            TaggedPacket {
                now: self.inicio + Duration::from_millis(ms),
                transport: TransportContext::default(),
                message: AttributedPacket::new(Packet::Rtp(paquete)),
            }
        }

        fn nuevo(&mut self, ms: u64, numero: u16, tipo: u8) {
            let mut carga = vec![0; 1_188];
            carga[0] = tipo;
            let msg = self.paquete(ms, VIDEO, numero, carga);
            self.salida.handle_write(msg).expect("lo admite");
        }

        /// Pide que se repita uno, por su propio flujo.
        fn repetir(&mut self, ms: u64, numero: u16) {
            let mut carga = numero.to_be_bytes().to_vec();
            carga.resize(1_188, 0);
            let mut msg = self.paquete(ms, VIDEO + 1, 0, carga);
            msg.message.add(Attribute::Retransmission);
            self.salida.handle_write(msg).expect("lo admite");
        }

        /// Cuantos paquetes salen en ese momento.
        fn salen(&mut self, ms: u64) -> usize {
            let ahora = self.inicio + Duration::from_millis(ms);
            self.salida.handle_timeout(ahora).expect("sale");
            std::iter::from_fn(|| self.salida.poll_write()).count()
        }
    }

    #[test]
    fn sin_limite_un_fotograma_grande_sale_de_golpe() {
        let mut p = Prueba::a(TOPE);
        (0..200).for_each(|n| p.nuevo(0, n, NORMAL));
        assert_eq!(p.salen(0), 200);
        assert_eq!(
            p.salida.poll_timeout(),
            None,
            "sin nada que enviar no despierta"
        );
    }

    #[test]
    fn con_limite_sale_al_ritmo_que_cabe() {
        // 960 kbps son 100 paquetes de 1200 bytes por segundo.
        let mut p = Prueba::a(960_000.0);
        (0..200).for_each(|n| p.nuevo(0, n, NORMAL));
        let salidos: usize = (0..=1_000).step_by(10).map(|ms| p.salen(ms)).sum();
        assert!((100..=115).contains(&salidos), "{salidos}");
    }

    #[test]
    fn el_sonido_no_espera_detras_de_la_imagen() {
        let mut p = Prueba::a(1_000.0);
        (0..20).for_each(|n| p.nuevo(0, n, NORMAL));
        while p.salida.poll_write().is_some() {}
        let mut msg = p.paquete(0, VIDEO + 9, 0, vec![0; 300]);
        if let Packet::Rtp(rtp) = &mut msg.message.packet {
            rtp.header.payload_type = SOUND_PAYLOAD_TYPE;
        }
        p.salida.handle_write(msg).expect("lo admite");
        assert!(p.salida.poll_write().is_some());
    }

    #[test]
    fn pedir_muchas_veces_lo_mismo_lo_repite_una() {
        let mut p = Prueba::a(TOPE);
        p.trafico.round_trip(Duration::from_millis(100));
        p.nuevo(0, 10, CABECERA);
        p.nuevo(0, 11, NORMAL);
        assert_eq!(p.salen(0), 2);

        for ms in [50, 60, 70] {
            p.repetir(ms, 11);
        }
        assert_eq!(p.salen(70), 1, "esperaba en la cola");
        p.repetir(150, 11);
        assert_eq!(p.salen(150), 0, "todavia puede llegar");
        p.repetir(200, 11);
        assert_eq!(p.salen(200), 1, "se perdio otra vez");
    }

    #[test]
    fn un_fotograma_completo_tira_lo_anterior() {
        let mut p = Prueba::a(1_000.0);
        p.nuevo(0, 65_530, CABECERA);
        (65_531..=65_535).for_each(|n| p.nuevo(0, n, NORMAL));
        p.nuevo(0, 0, CABECERA);
        p.nuevo(0, 1, NORMAL);
        p.salida.ritmo.set_target_bitrate(TOPE);
        assert_eq!(
            p.salen(10),
            2,
            "solo lo nuevo, aunque el numero diera la vuelta"
        );

        p.repetir(500, 65_533);
        assert_eq!(p.salen(500), 0, "lo viejo ya no se repite");
        p.repetir(500, 1);
        assert_eq!(p.salen(500), 1);
    }

    #[tokio::test(start_paused = true)]
    async fn quien_captura_espera_mientras_haya_cola() {
        let mut p = Prueba::a(960_000.0);
        p.trafico.room().await;

        (0..100).for_each(|n| p.nuevo(0, n, NORMAL));
        let espera = tokio::spawn({
            let trafico = Arc::clone(&p.trafico);
            async move { trafico.room().await }
        });
        tokio::task::yield_now().await;
        assert!(!espera.is_finished(), "hay un segundo de cola");

        p.salida.ritmo.set_target_bitrate(TOPE);
        p.salen(100);
        espera.await.expect("sigue en cuanto se vacia");
    }

    #[tokio::test(start_paused = true)]
    async fn quien_captura_espera_a_lo_que_va_de_camino_a_la_cola() {
        let mut p = Prueba::a(TOPE);
        let espera = |trafico: &Arc<Traffic>| {
            let trafico = Arc::clone(trafico);
            tokio::spawn(async move { trafico.room().await })
        };

        p.trafico.sending();
        let primera = espera(&p.trafico);
        tokio::task::yield_now().await;
        assert!(!primera.is_finished(), "aun no ha llegado a la cola");

        let mut ultimo = p.paquete(0, VIDEO, 0, vec![NORMAL; 100]);
        if let Packet::Rtp(rtp) = &mut ultimo.message.packet {
            rtp.header.marker = true;
        }
        p.salida.handle_write(ultimo).expect("lo admite");
        primera.await.expect("ya ha llegado, y cabe");

        // Uno que se pierde por el camino no la para para siempre.
        p.trafico.sending();
        let antes = tokio::time::Instant::now();
        espera(&p.trafico).await.expect("se cansa");
        assert_eq!(antes.elapsed(), PACIENCIA);
        p.trafico.room().await;
        assert_eq!(antes.elapsed(), PACIENCIA, "y no lo vuelve a esperar");
    }
}
