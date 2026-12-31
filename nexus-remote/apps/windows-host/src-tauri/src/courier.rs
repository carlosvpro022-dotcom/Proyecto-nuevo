//! A que ritmo sale un archivo para que no estorbe.
//!
//! Todo va por la misma conexion: la imagen, las teclas y los archivos. Un archivo
//! enviado a toda velocidad llena la cola de la red, y lo demas espera detras. Medido:
//! con 5, 20 y 50 Mbps, **la imagen se quedaba parada** hasta el final de la descarga.
//!
//! Aqui el archivo cede el paso. Sale por tandas, y cada una espera a que la anterior
//! haya llegado, asi que nunca hay en la red mas de una. Lo que tardo dice si habia
//! cola: si la habia, la siguiente es menor y ademas se espera; si no, es mayor.

use std::collections::VecDeque;
use std::time::{Duration, Instant};

/// La menor tanda.
const MINIMA: usize = 8 * 1024;
/// La mayor.
const MAXIMA: usize = 1024 * 1024;
/// Cola que se acepta causar.
const COLA: Duration = Duration::from_millis(30);
/// Cada cuanto se vuelve a mirar lo que se tarda sin estorbar.
const ENTRE_SONDEOS: Duration = Duration::from_secs(5);
/// Sondeos que se recuerdan: si el camino pasa a ser otro, los viejos sobran.
const SONDEOS: usize = 3;
/// Lo mas que se espera de una vez.
const PAUSA_MAXIMA: Duration = Duration::from_millis(500);
/// Lo mas deprisa que sale, en bytes por segundo.
///
/// Dentro de casa la red no hace cola, pero el equipo si: medido con 120 MB en un
/// mismo equipo, sin tope alguna tecla tardaba mas de medio segundo.
const TOPE: u32 = 20_000_000;

/// Decide el tamano de cada tanda.
#[derive(Debug)]
pub struct Courier {
    tanda: usize,
    /// Lo que tardaron en llegar las ultimas tandas minimas.
    sondeos: VecDeque<Duration>,
    ultimo_sondeo: Option<Instant>,
    sondeando: bool,
}

impl Default for Courier {
    fn default() -> Self {
        Self {
            tanda: MINIMA,
            sondeos: VecDeque::new(),
            ultimo_sondeo: None,
            sondeando: false,
        }
    }
}

impl Courier {
    /// Bytes de la tanda siguiente.
    pub fn next_burst(&mut self, ahora: Instant) -> usize {
        self.sondeando = self
            .ultimo_sondeo
            .is_none_or(|antes| ahora.saturating_duration_since(antes) >= ENTRE_SONDEOS);
        if self.sondeando { MINIMA } else { self.tanda }
    }

    /// La tanda de `bytes` llego en `tarda`. Devuelve lo que hay que esperar.
    pub fn delivered(&mut self, ahora: Instant, bytes: usize, tarda: Duration) -> Duration {
        let bytes = u32::try_from(bytes).unwrap_or(u32::MAX);
        let tope = (Duration::from_secs(1) * bytes / TOPE).saturating_sub(tarda);
        if self.sondeando {
            self.ultimo_sondeo = Some(ahora);
            self.sondeos.push_back(tarda);
            if self.sondeos.len() > SONDEOS {
                self.sondeos.pop_front();
            }
            return tope;
        }
        let sin_cola = self.sondeos.iter().min().copied().unwrap_or(tarda);
        let cola = tarda.saturating_sub(sin_cola);
        if cola <= COLA {
            self.tanda = (self.tanda * 3 / 2).min(MAXIMA);
            return tope;
        }
        let parte = (COLA.as_secs_f64() / cola.as_secs_f64()).max(0.5);
        self.tanda = ((self.tanda as f64 * parte) as usize).max(MINIMA);
        cola.min(PAUSA_MAXIMA)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Descarga durante `segundos` por una red en la que queda libre `libre`, en bytes
    /// por segundo. Devuelve los bytes por segundo y la cola mas larga del final.
    fn descargar(libre: f64, viaje: Duration, segundos: u64) -> (f64, Duration) {
        let inicio = Instant::now();
        let fin = Duration::from_secs(segundos);
        let mut courier = Courier::default();
        let (mut ahora, mut total, mut peor) = (Duration::ZERO, 0, Duration::ZERO);
        while ahora < fin {
            let bytes = courier.next_burst(inicio + ahora);
            let en_salir = Duration::from_secs_f64(bytes as f64 / libre);
            let tarda = viaje + en_salir;
            ahora += tarda;
            if ahora > fin / 2 {
                peor = peor.max(en_salir);
            }
            total += bytes;
            ahora += courier.delivered(inicio + ahora, bytes, tarda);
        }
        (total as f64 / ahora.as_secs_f64(), peor)
    }

    #[test]
    fn no_hace_cola_y_aprovecha_lo_que_hay() {
        for (mbps, viaje, al_menos) in [(5.0, 10, 0.4), (20.0, 10, 0.5), (50.0, 50, 0.25)] {
            let libre = mbps * 1e6 / 8.0;
            let (llega, cola) = descargar(libre, Duration::from_millis(viaje), 30);
            assert!(cola < Duration::from_millis(80), "{mbps} Mbps: {cola:?}");
            assert!(llega > libre * al_menos, "{mbps} Mbps: {llega} B/s");
        }
    }

    #[test]
    fn nunca_pasa_del_tope() {
        let (llega, _) = descargar(1e9, Duration::from_millis(1), 10);
        assert!(llega <= f64::from(TOPE) * 1.01, "{llega}");
        assert!(llega > f64::from(TOPE) * 0.8, "{llega}");
    }

    #[test]
    fn con_cola_ajena_se_encoge_y_espera() {
        let mut courier = Courier::default();
        let mut ahora = Instant::now();
        for _ in 0..12 {
            let bytes = courier.next_burst(ahora);
            ahora += courier.delivered(ahora, bytes, Duration::from_millis(10));
        }
        let antes = courier.tanda;
        let pausa = courier.delivered(ahora, antes, Duration::from_millis(210));
        assert_eq!(courier.tanda, antes / 2);
        assert_eq!(pausa, Duration::from_millis(200));
    }

    #[test]
    fn si_el_camino_se_alarga_vuelve_a_crecer() {
        let mut courier = Courier::default();
        let mut ahora = Instant::now();
        for tarda in [10_u64, 200] {
            let fin = ahora + Duration::from_secs(30);
            while ahora < fin {
                let bytes = courier.next_burst(ahora);
                let tarda = Duration::from_millis(tarda);
                ahora += tarda;
                ahora += courier.delivered(ahora, bytes, tarda);
            }
        }
        assert!(courier.tanda > 100 * 1024, "{}", courier.tanda);
    }
}
