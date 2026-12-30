//! Cuanto cabe por la red en cada momento.
//!
//! El otro extremo cuenta, paquete a paquete, cuando le llego cada uno (es el
//! aviso estandar *transport-wide congestion control*, que mandan todos los
//! navegadores). De ahi salen las dos senales de que se envia de mas: los
//! paquetes **hacen cola** o **se pierden**.
//!
//! # Lo que se decide aqui
//!
//! **Sin pruebas no hay limite.** Mientras la red aguante, esto no dice nada y la
//! pantalla sale con la calidad que se pidio.
//!
//! **Cuenta la cola que no se vacia, no un pico.** Un fotograma grande hace cola
//! siempre, y una red inalámbrica se atasca un instante cada poco. Por eso se mira el paquete
//! que *menos* espero de cada tramo: si hasta ese espero, es que sobra envio.
//!
//! **Se baja de una vez y se sube poco a poco.** Al bajar se sabe a cuanto: mientras
//! hay cola, la linea va llena, y lo que llega entonces es justo lo que cabe. Lo que
//! llega en los huecos no cuenta: seria tomar por poca red que no hubiera que enviar.
//!
//! La biblioteca trae otro estimador, el de Google. No se usa porque, despues de
//! una bajada, el suyo sube 60 kbps por segundo: volver de 1 a 20 Mbps le llevaria
//! cinco minutos.

use std::collections::VecDeque;
use std::sync::Arc;
use std::time::{Duration, Instant};

use rtc::interceptor::{BandwidthEstimator, PacketReport};
use tokio::sync::mpsc;

use crate::outlet::Traffic;
use crate::peer::PeerEvent;

/// Cada cuanto se decide.
const TRAMO: Duration = Duration::from_millis(250);
/// Paquetes sin los que un tramo no dice nada: se espera a tener mas.
const PAQUETES_MINIMOS: usize = 5;
/// Pausa tras la que lo acumulado ya no vale: la pantalla estuvo quieta.
const SILENCIO: Duration = Duration::from_millis(700);
/// Cola sostenida a partir de la cual se envia de mas.
const COLA_ALTA_MS: f64 = 50.0;
/// Cola con la que todavia se puede subir.
const COLA_BAJA_MS: f64 = 25.0;
/// Perdida a partir de la cual se baja.
const PERDIDA_ALTA: f64 = 0.10;
/// Perdida con la que todavia se puede subir.
const PERDIDA_BAJA: f64 = 0.03;
/// Al hacer cola se envia algo menos de lo que cabe, para que se vacie.
const AL_VACIAR: f64 = 0.85;
/// Lo que tarda en notarse una bajada. Antes no se vuelve a bajar.
const ENTRE_BAJADAS: Duration = Duration::from_secs(1);
/// Tramos que se recuerdan para saber cuanto se tarda sin cola: diez segundos.
const MEMORIA_SIN_COLA: usize = 40;
/// Si bajando tanto tiempo la espera no cede, no es cola: el camino es mas largo.
const CAMINO_NUEVO: Duration = Duration::from_secs(4);
/// Lo que se sube por segundo.
const SUBIDA: f64 = 1.25;
/// Lo que se sube por segundo cerca de donde hubo que bajar.
const SUBIDA_CON_CUIDADO: f64 = 1.04;
/// Tiempo durante el que se recuerda donde hubo que bajar.
const MEMORIA_DEL_TECHO: Duration = Duration::from_secs(10);
/// Lo menos que se pide, en bits por segundo.
const SUELO: f64 = 200_000.0;
/// Por encima de esto ya no hay limite: es el maximo de un perfil de calidad.
pub(crate) const TOPE: f64 = 60_000_000.0;
/// Cada cuanto se repite el limite, por si quien lo aplica estaba esperando.
const REPETIR: Duration = Duration::from_secs(1);

/// Lo que va llegando hasta que se decide.
#[derive(Debug, Default)]
struct Tramo {
    inicio: Option<Instant>,
    paquetes: usize,
    perdidos: usize,
    /// Lo que espero el que menos, en milisegundos y sin origen comun.
    espera: Option<f64>,
    bytes: usize,
    /// Tiempo que la linea estuvo llena, en segundos, y bytes que pasaron en el.
    llena: f64,
    bytes_llena: usize,
}

impl Tramo {
    /// Bits por segundo que caben, si la linea estuvo llena lo bastante para saberlo.
    fn cabe(&self) -> Option<f64> {
        (self.llena > 0.03).then(|| self.bytes_llena as f64 * 8.0 / self.llena)
    }
}

/// Sigue lo que cabe por la red a partir de lo que cuenta el otro extremo.
#[derive(Debug, Default)]
struct Medidor {
    origen: Option<Instant>,
    tramo: Tramo,
    ultimo_aviso: Option<Instant>,
    /// Lo que espero el que menos en cada uno de los ultimos tramos.
    esperas: VecDeque<f64>,
    cola_anterior: f64,
    /// Ultima llegada, en milisegundos del reloj del otro extremo.
    llegada_anterior: f64,
    /// Desde cuando hay cola y no cede.
    con_cola: Option<Instant>,
    ultima_bajada: Option<Instant>,
    /// Lo que cabia la ultima vez que hubo que bajar.
    techo: f64,
    /// Bits por segundo que se pueden enviar, o nada si no hay motivo para limitar.
    limite: Option<f64>,
}

impl Medidor {
    fn anotar(&mut self, ahora: Instant, paquetes: &[PacketReport]) {
        if self
            .ultimo_aviso
            .replace(ahora)
            .is_some_and(|antes| ahora.saturating_duration_since(antes) > SILENCIO)
        {
            self.tramo = Tramo::default();
        }

        for paquete in paquetes {
            let origen = *self.origen.get_or_insert(paquete.departure);
            self.tramo.paquetes += 1;
            if !paquete.arrived {
                self.tramo.perdidos += 1;
                continue;
            }
            let Some(llegada) = paquete.arrival else {
                continue;
            };
            let salida = paquete.departure.saturating_duration_since(origen);
            // Son dos relojes distintos: la resta no es lo que tardo, pero
            // comparada con otras dice cuanto mas o menos tardo.
            let llegada = llegada.as_secs_f64() * 1_000.0;
            let espera = llegada - salida.as_secs_f64() * 1_000.0;
            let minima = self.tramo.espera.map_or(espera, |e| e.min(espera));
            self.tramo.espera = Some(minima);
            self.tramo.bytes += paquete.size;

            // Si sin cola habria llegado antes que el anterior, es que estuvo detras
            // de el: entre uno y otro la linea no paro.
            let sin_cola = llegada - (espera - self.sin_cola(minima));
            if sin_cola < self.llegada_anterior && llegada > self.llegada_anterior {
                self.tramo.llena += (llegada - self.llegada_anterior) / 1_000.0;
                self.tramo.bytes_llena += paquete.size;
            }
            self.llegada_anterior = self.llegada_anterior.max(llegada);
        }

        let inicio = *self.tramo.inicio.get_or_insert(ahora);
        if ahora.saturating_duration_since(inicio) >= TRAMO
            && self.tramo.paquetes >= PAQUETES_MINIMOS
        {
            let tramo = std::mem::take(&mut self.tramo);
            self.decidir(ahora, ahora.saturating_duration_since(inicio), &tramo);
        }
    }

    /// Lo que se tarda cuando no hay cola: lo menos que se ha visto hace poco.
    fn sin_cola(&self, minima: f64) -> f64 {
        self.esperas.iter().copied().fold(minima, f64::min)
    }

    fn decidir(&mut self, ahora: Instant, duracion: Duration, tramo: &Tramo) {
        let cola = tramo.espera.map_or(self.cola_anterior, |espera| {
            self.esperas.push_back(espera);
            if self.esperas.len() > MEMORIA_SIN_COLA {
                self.esperas.pop_front();
            }
            espera - self.sin_cola(espera)
        });
        let cede = cola < self.cola_anterior * 0.9;
        self.cola_anterior = cola;
        let perdida = tramo.perdidos as f64 / tramo.paquetes.max(1) as f64;

        if cola <= COLA_ALTA_MS || cede {
            self.con_cola = None;
        } else {
            let desde = *self.con_cola.get_or_insert(ahora);
            if ahora.saturating_duration_since(desde) >= CAMINO_NUEVO {
                // Por ejemplo, al pasar de WiFi a datos moviles.
                self.esperas.clear();
                self.con_cola = None;
                self.cola_anterior = 0.0;
                return;
            }
            if let Some(cabe) = tramo.cabe() {
                self.bajar(ahora, cabe, cabe * AL_VACIAR);
            }
            return;
        }

        if perdida > PERDIDA_ALTA {
            let llega = tramo.bytes as f64 * 8.0 / duracion.as_secs_f64().max(0.001);
            let envia = self.limite.unwrap_or(llega);
            self.bajar(ahora, envia, envia * (1.0 - perdida / 2.0));
        } else if cola < COLA_BAJA_MS && perdida < PERDIDA_BAJA {
            self.subir(ahora, duracion);
        }
    }

    /// Baja a `nuevo`, porque con `techo` ya se envia de mas.
    fn bajar(&mut self, ahora: Instant, techo: f64, nuevo: f64) {
        if self
            .ultima_bajada
            .is_some_and(|antes| ahora.saturating_duration_since(antes) < ENTRE_BAJADAS)
        {
            return;
        }
        let nuevo = nuevo.clamp(SUELO, TOPE);
        self.limite = Some(self.limite.map_or(nuevo, |antes| antes.min(nuevo)));
        self.techo = techo;
        self.ultima_bajada = Some(ahora);
    }

    fn subir(&mut self, ahora: Instant, duracion: Duration) {
        let Some(limite) = self.limite else { return };
        let reciente = self
            .ultima_bajada
            .is_some_and(|antes| ahora.saturating_duration_since(antes) < MEMORIA_DEL_TECHO);
        let ritmo = if reciente && limite > self.techo * 0.8 {
            SUBIDA_CON_CUIDADO
        } else {
            SUBIDA
        };
        let nuevo = limite * ritmo.powf(duracion.as_secs_f64().min(1.0));
        self.limite = (nuevo < TOPE).then_some(nuevo);
    }
}

/// El medidor, puesto donde la conexion ve pasar los avisos del otro extremo.
#[derive(Debug)]
pub(crate) struct NetworkEstimator {
    medidor: Medidor,
    events: mpsc::Sender<PeerEvent>,
    traffic: Arc<Traffic>,
    dicho: Option<(u32, Instant)>,
}

impl NetworkEstimator {
    pub(crate) fn new(events: mpsc::Sender<PeerEvent>, traffic: Arc<Traffic>) -> Self {
        Self {
            medidor: Medidor::default(),
            events,
            traffic,
            dicho: None,
        }
    }

    /// Cuenta el limite si cambio lo bastante, o si hace un rato que se dijo.
    fn contar(&mut self, ahora: Instant) {
        let kbps = self
            .medidor
            .limite
            .map(|bps| (bps / 1_000.0).round() as u32);
        // Nunca se ha limitado y sigue sin hacer falta: no hay nada que contar.
        let Some(valor) = kbps.or(self.dicho.map(|_| u32::MAX)) else {
            return;
        };
        let toca = self.dicho.is_none_or(|(antes, cuando)| {
            valor.abs_diff(antes) > antes / 20 || ahora.saturating_duration_since(cuando) >= REPETIR
        });
        // Si la cola esta llena no se da por dicho: se repite en el siguiente aviso.
        if toca && self.events.try_send(PeerEvent::Bandwidth { kbps }).is_ok() {
            self.dicho = Some((valor, ahora));
        }
    }
}

impl BandwidthEstimator for NetworkEstimator {
    fn on_reports(&mut self, now: Instant, reports: &[PacketReport]) {
        if let Some(ultimo) = reports.iter().rfind(|r| r.arrived) {
            self.traffic
                .round_trip(now.saturating_duration_since(ultimo.departure));
        }
        if !reports.is_empty() {
            self.medidor.anotar(now, reports);
            self.contar(now);
        }
    }

    fn target_bitrate(&self) -> f64 {
        self.medidor.limite.unwrap_or(TOPE)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use rtc::rtcp::transport_feedbacks::cc_feedback_report::Ecn;

    const PAQUETE: usize = 1_200;

    /// Una red simulada: caben tantos bits por segundo, y lo que sobra hace cola.
    struct Red {
        medidor: Medidor,
        inicio: Instant,
        ahora: Duration,
        /// Cuando queda libre la linea.
        libre: Duration,
        viaje: Duration,
        cola_maxima: Duration,
        /// Se pierde uno de cada tantos, ademas de lo que no quepa en la cola.
        pierde_uno_de: u64,
        enviados: u64,
    }

    impl Red {
        fn nueva() -> Self {
            Self {
                medidor: Medidor::default(),
                inicio: Instant::now(),
                ahora: Duration::ZERO,
                libre: Duration::ZERO,
                viaje: Duration::from_millis(30),
                cola_maxima: Duration::from_millis(400),
                pierde_uno_de: u64::MAX,
                enviados: 0,
            }
        }

        /// Envia 60 fotogramas por segundo durante `segundos`, gastando `quiere` o
        /// lo que permita el medidor. Devuelve lo que acaba enviando.
        fn durante(&mut self, segundos: f64, cabe: f64, quiere: f64) -> f64 {
            let fin = self.ahora + Duration::from_secs_f64(segundos);
            let mut avisar = Vec::new();
            let mut fotogramas = 0;
            let mut envia = quiere;
            while self.ahora < fin {
                envia = self.medidor.limite.unwrap_or(f64::MAX).min(quiere);
                let trozos = (envia / 60.0 / 8.0 / PAQUETE as f64).round().max(1.0) as usize;
                for _ in 0..trozos {
                    avisar.push(self.enviar(cabe));
                }
                self.ahora += Duration::from_micros(16_667);
                fotogramas += 1;
                if fotogramas % 6 == 0 {
                    let cuando = self.inicio + self.ahora + self.viaje * 2;
                    self.medidor.anotar(cuando, &std::mem::take(&mut avisar));
                }
            }
            envia
        }

        fn enviar(&mut self, cabe: f64) -> PacketReport {
            self.enviados += 1;
            let empieza = self.libre.max(self.ahora);
            let llega = empieza.saturating_sub(self.ahora) <= self.cola_maxima
                && !self.enviados.is_multiple_of(self.pierde_uno_de);
            if llega {
                self.libre = empieza + Duration::from_secs_f64(PAQUETE as f64 * 8.0 / cabe);
            }
            PacketReport {
                ssrc: 1,
                id: self.enviados,
                rtp_sequence_number: 0,
                is_twcc: true,
                twcc_sequence_number: 0,
                size: PAQUETE,
                arrived: llega,
                departure: self.inicio + self.ahora,
                // El reloj del otro extremo no es el de aqui.
                arrival: llega.then(|| Duration::from_secs(9_000) + self.libre + self.viaje),
                ecn: Ecn::default(),
            }
        }

        fn cola(&self) -> Duration {
            self.libre.saturating_sub(self.ahora)
        }
    }

    #[test]
    fn con_buena_red_no_se_limita_nada() {
        let mut red = Red::nueva();
        red.durante(30.0, 50e6, 20e6);
        assert_eq!(red.medidor.limite, None);
    }

    #[test]
    fn un_atasco_de_un_instante_no_cuenta() {
        let mut red = Red::nueva();
        for _ in 0..10 {
            red.durante(2.0, 50e6, 20e6);
            // La linea se para una decima, como una WiFi que cambia de canal.
            red.libre = red.ahora + Duration::from_millis(100);
        }
        assert_eq!(red.medidor.limite, None);
    }

    #[test]
    fn si_la_red_se_estrecha_se_baja_a_lo_que_cabe_y_la_cola_se_vacia() {
        let mut red = Red::nueva();
        red.durante(5.0, 50e6, 20e6);
        red.durante(5.0, 1e6, 20e6);
        let limite = red.medidor.limite.expect("hay que limitar");
        assert!((0.6e6..1.1e6).contains(&limite), "{limite}");
        assert!(red.cola() < Duration::from_millis(100), "{:?}", red.cola());
    }

    #[test]
    fn con_poca_red_se_queda_cerca_de_lo_que_cabe_sin_hundirse() {
        let mut red = Red::nueva();
        red.durante(10.0, 3e6, 20e6);
        for _ in 0..60 {
            let envia = red.durante(1.0, 3e6, 20e6);
            assert!((1.5e6..4.5e6).contains(&envia), "{envia}");
        }
    }

    #[test]
    fn enviar_a_rafagas_no_es_tener_poca_red() {
        let mut red = Red::nueva();
        red.durante(5.0, 3e6, 20e6);
        // Un fotograma completo de vez en cuando y nada en medio: hace cola, pero la
        // linea esta casi siempre libre.
        for _ in 0..15 {
            red.ahora += Duration::from_millis(500);
            let rafaga: Vec<_> = (0..80).map(|_| red.enviar(3e6)).collect();
            let cuando = red.inicio + red.libre + red.viaje * 2;
            for trozo in rafaga.chunks(20) {
                red.medidor.anotar(cuando, trozo);
            }
        }
        let limite = red.medidor.limite.unwrap_or(TOPE);
        assert!(limite > 1.5e6, "se hundio hasta {limite}");
    }

    #[test]
    fn al_volver_la_red_vuelve_la_calidad_en_menos_de_medio_minuto() {
        let mut red = Red::nueva();
        red.durante(10.0, 1e6, 20e6);
        let envia = red.durante(30.0, 50e6, 20e6);
        assert!(envia >= 20e6, "{envia}");
    }

    #[test]
    fn perder_muchos_paquetes_baja_y_perder_alguno_no() {
        let mut red = Red::nueva();
        red.pierde_uno_de = 50;
        red.durante(10.0, 50e6, 20e6);
        assert_eq!(red.medidor.limite, None, "un 2 % es normal");

        red.pierde_uno_de = 5;
        red.durante(3.0, 50e6, 20e6);
        assert!(red.medidor.limite.is_some_and(|l| l < 17e6));
    }

    #[test]
    fn un_camino_mas_largo_no_es_una_cola() {
        let mut red = Red::nueva();
        red.durante(10.0, 50e6, 20e6);
        // Pasa de WiFi a datos moviles: tarda mas, pero cabe lo mismo.
        red.viaje = Duration::from_millis(150);
        red.durante(5.0, 50e6, 20e6);
        let peor = red.medidor.limite.unwrap_or(TOPE);
        assert!(peor > 5e6, "se hundio hasta {peor}");
        let envia = red.durante(15.0, 50e6, 20e6);
        assert!(envia >= 20e6, "{envia}");
    }

    #[test]
    fn la_pantalla_quieta_no_se_confunde_con_poca_red() {
        let mut red = Red::nueva();
        for _ in 0..10 {
            red.durante(0.5, 50e6, 20e6);
            red.ahora += Duration::from_secs(5);
        }
        assert_eq!(red.medidor.limite, None);
    }

    #[test]
    fn solo_se_cuenta_lo_que_cambia_y_se_repite_cada_segundo() {
        let (envia, mut recibe) = mpsc::channel(8);
        let mut red = NetworkEstimator::new(envia, Arc::default());
        let ahora = Instant::now();
        red.contar(ahora);
        assert!(
            recibe.try_recv().is_err(),
            "sin limite no hay nada que decir"
        );

        red.medidor.limite = Some(1e6);
        red.contar(ahora);
        red.medidor.limite = Some(1.01e6);
        red.contar(ahora);
        assert_eq!(
            recibe.try_recv(),
            Ok(PeerEvent::Bandwidth { kbps: Some(1_000) })
        );
        assert!(recibe.try_recv().is_err(), "un 1 % no es un cambio");

        red.medidor.limite = None;
        red.contar(ahora);
        assert_eq!(recibe.try_recv(), Ok(PeerEvent::Bandwidth { kbps: None }));
        red.contar(ahora + REPETIR);
        assert_eq!(recibe.try_recv(), Ok(PeerEvent::Bandwidth { kbps: None }));
    }
}
