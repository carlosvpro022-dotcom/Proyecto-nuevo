//! El sonido del equipo, camino del telefono.
//!
//! Solo se captura mientras la sesion lo pide y tiene permiso. Va en su propio hilo, como
//! la pantalla: capturar y comprimir no puede retrasar el raton.
//!
//! El silencio no se envia. Se cuenta, y el siguiente paquete dice cuanto duro, para que
//! el otro extremo no crea que llega tarde.

use std::sync::Arc;
use std::sync::atomic::{AtomicBool, AtomicU32, Ordering};
use std::time::{Duration, Instant};

use nexus_audio::{AudioCapturer, AudioError, FRAME_SAMPLES, FRAME_VALUES, SoundEncoder};
use nexus_core::Timestamp;
use tokio::sync::mpsc;

/// De donde sale el sonido de cada sesion.
pub type SoundSource = fn() -> Box<dyn AudioCapturer>;

/// Paquetes que esperan a salir: cien milisegundos. Lo que no quepa se tira, porque el
/// sonido que llega tarde no sirve.
pub const QUEUE_DEPTH: usize = 5;

/// Cada cuanto se mira si hay muestras.
const POLL: Duration = Duration::from_millis(5);
/// Lo que se espera a completar un paquete antes de rellenarlo con silencio.
const TAIL: Duration = Duration::from_millis(40);
/// Paquetes de silencio que aun se envian, para no cortar un final suave.
const QUIET_FRAMES: u32 = 10;
/// Lo que puede atrasarse la cuenta de muestras antes de dar un salto.
const SLACK: Duration = Duration::from_millis(60);
/// Cada cuanto se vuelve a intentar si la salida de sonido desaparecio.
const RETRY: Duration = Duration::from_secs(1);

/// Lo que produce el hilo del sonido.
#[derive(Debug, PartialEq, Eq)]
pub enum SoundOutput {
    /// Un paquete de Opus.
    Packet {
        /// El paquete.
        data: Vec<u8>,
        /// Muestras de silencio que hubo antes.
        skipped: u32,
    },
    /// No se pudo empezar a capturar.
    Broken {
        /// Motivo legible.
        detail: String,
    },
}

/// Lo que la sesion le va diciendo al hilo.
#[derive(Debug)]
pub struct SoundControl {
    stop: AtomicBool,
    kbps: AtomicU32,
}

impl SoundControl {
    /// Empieza a lo que quepa por la red.
    #[must_use]
    pub fn new(network_kbps: Option<u32>) -> Arc<Self> {
        Arc::new(Self {
            stop: AtomicBool::new(false),
            kbps: AtomicU32::new(bitrate_for(network_kbps)),
        })
    }

    /// Empieza a estos kilobits por segundo, ya decididos en otro proceso.
    #[must_use]
    pub fn at(kbps: u32) -> Arc<Self> {
        Arc::new(Self {
            stop: AtomicBool::new(false),
            kbps: AtomicU32::new(kbps.clamp(6, 510)),
        })
    }

    /// Cambia los kilobits por segundo, ya decididos en otro proceso.
    pub fn set_kbps(&self, kbps: u32) {
        self.kbps.store(kbps.clamp(6, 510), Ordering::Relaxed);
    }

    /// Kilobits por segundo de ahora.
    #[must_use]
    pub fn kbps(&self) -> u32 {
        self.kbps.load(Ordering::Relaxed)
    }

    /// Si se pidio parar.
    #[must_use]
    pub fn is_stopped(&self) -> bool {
        self.stop.load(Ordering::Relaxed)
    }

    /// Ajusta la tasa a lo que cabe por la red.
    pub fn adapt(&self, network_kbps: Option<u32>) {
        self.kbps
            .store(bitrate_for(network_kbps), Ordering::Relaxed);
    }

    /// Que el hilo pare. Tarda milisegundos.
    pub fn stop(&self) {
        self.stop.store(true, Ordering::Relaxed);
    }
}

/// Kilobits por segundo del sonido. Con poca red, la imagen los necesita mas.
const fn bitrate_for(network_kbps: Option<u32>) -> u32 {
    match network_kbps {
        Some(0..700) => 32,
        Some(700..3_000) => 64,
        _ => 128,
    }
}

/// Junta muestras en paquetes y lleva la cuenta del silencio.
struct Packer {
    encoder: SoundEncoder,
    pending: Vec<i16>,
    last_data: Instant,
    quiet: u32,
    /// Cuando empezo la cuenta, y muestras contadas desde entonces.
    origin: Instant,
    position: u64,
}

fn samples(time: Duration) -> u64 {
    u64::try_from(time.as_micros() * 48 / 1_000).unwrap_or(u64::MAX)
}

impl Packer {
    fn new(kbps: u32, now: Instant) -> Result<Self, AudioError> {
        Ok(Self {
            encoder: SoundEncoder::new(kbps)?,
            pending: Vec::with_capacity(FRAME_VALUES * 4),
            last_data: now,
            quiet: QUIET_FRAMES,
            origin: now,
            position: 0,
        })
    }

    fn add(&mut self, bytes: &[u8], now: Instant) {
        self.pending.extend(
            bytes
                .as_chunks::<2>()
                .0
                .iter()
                .map(|par| i16::from_le_bytes(*par)),
        );
        self.last_data = now;
    }

    /// Si no llega nada mas, completa con silencio lo que quedo a medias.
    fn idle(&mut self, now: Instant) {
        if !self.pending.is_empty() && now.saturating_duration_since(self.last_data) >= TAIL {
            self.pending
                .resize(self.pending.len().next_multiple_of(FRAME_VALUES), 0);
        }
    }

    /// El siguiente paquete, si hay muestras para el.
    fn next(&mut self, kbps: u32, now: Instant) -> Result<Option<SoundOutput>, AudioError> {
        while self.pending.len() >= FRAME_VALUES {
            let frame: Vec<i16> = self.pending.drain(..FRAME_VALUES).collect();
            if frame.iter().all(|sample| *sample == 0) {
                self.quiet = self.quiet.saturating_add(1);
                if self.quiet > QUIET_FRAMES {
                    continue;
                }
            } else {
                self.quiet = 0;
            }
            // Las muestras se cuentan seguidas, que es como suenan. Solo si la cuenta se
            // queda atras del reloj es que hubo silencio, y se salta de una vez.
            let clock = samples(now.saturating_duration_since(self.origin));
            let behind = clock.saturating_sub(self.position);
            let skipped = if behind > samples(SLACK) { behind } else { 0 };
            self.position += skipped + FRAME_SAMPLES as u64;
            self.encoder.set_kbps(kbps)?;
            return Ok(Some(SoundOutput::Packet {
                data: self.encoder.encode(&frame)?,
                skipped: u32::try_from(skipped).unwrap_or(u32::MAX),
            }));
        }
        Ok(None)
    }
}

/// Captura y comprime hasta que se le pide parar. Es lo que corre en el hilo del sonido.
///
/// No poder empezar se dice. Si despues desaparece la salida de sonido, se vuelve a
/// intentar cada poco: enchufar unos auriculares no puede dejar la sesion muda.
pub fn serve(source: SoundSource, control: &SoundControl, output: &mpsc::Sender<SoundOutput>) {
    if let Err(error) = run(source, control, output) {
        tracing::warn!(%error, "no se puede enviar el sonido");
        let _ = output.blocking_send(SoundOutput::Broken {
            detail: error.to_string(),
        });
    }
}

fn run(
    source: SoundSource,
    control: &SoundControl,
    output: &mpsc::Sender<SoundOutput>,
) -> Result<(), AudioError> {
    let mut capturer = source();
    capturer.start()?;
    let mut packer = Packer::new(control.kbps.load(Ordering::Relaxed), Instant::now())?;

    while !control.stop.load(Ordering::Relaxed) && !output.is_closed() {
        match capturer.read(Timestamp::now()) {
            Ok(buffer) => packer.add(&buffer.data, Instant::now()),
            Err(AudioError::WouldBlock) => {
                std::thread::sleep(POLL);
                packer.idle(Instant::now());
            }
            Err(error) => {
                tracing::info!(%error, "se vuelve a abrir la salida de sonido");
                if capturer.start().is_err() {
                    std::thread::sleep(RETRY);
                }
            }
        }
        while let Some(packet) =
            packer.next(control.kbps.load(Ordering::Relaxed), Instant::now())?
        {
            // Si no cabe se tira. La cuenta de muestras ya lo incluye.
            let _ = output.try_send(packet);
        }
    }
    capturer.stop()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn tono(muestras: usize) -> Vec<u8> {
        (0..muestras)
            .flat_map(|i| [i16::try_from(i % 100).unwrap_or(0) * 100 + 1; 2])
            .flat_map(i16::to_le_bytes)
            .collect()
    }

    fn saltos(packer: &mut Packer, now: Instant) -> Vec<u32> {
        std::iter::from_fn(|| packer.next(64, now).expect("comprime"))
            .map(|salida| match salida {
                SoundOutput::Packet { skipped, .. } => skipped,
                SoundOutput::Broken { detail } => panic!("{detail}"),
            })
            .collect()
    }

    #[test]
    fn el_sonido_seguido_no_da_saltos() {
        let inicio = Instant::now();
        let mut packer = Packer::new(64, inicio).expect("arranca");
        let mut total = 0;
        // Llega cada diez milisegundos, con retrasos desiguales como los de verdad.
        for n in 1..=100_u64 {
            let ahora = inicio + Duration::from_millis(n * 10 + n % 3 * 7);
            packer.add(&tono(480), ahora);
            let s = saltos(&mut packer, ahora);
            assert!(s.iter().all(|s| *s == 0), "{s:?}");
            total += s.len();
        }
        assert_eq!(total, 50);
    }

    #[test]
    fn el_silencio_no_se_envia_pero_se_cuenta() {
        let inicio = Instant::now();
        let mut packer = Packer::new(64, inicio).expect("arranca");
        packer.add(&tono(960), inicio);
        assert_eq!(saltos(&mut packer, inicio), [0]);
        packer.add(&vec![0; 48_000 * 4], inicio + Duration::from_secs(1));
        let cola = saltos(&mut packer, inicio + Duration::from_secs(1));
        assert_eq!(cola.len(), QUIET_FRAMES as usize);

        let luego = inicio + Duration::from_secs(5);
        packer.add(&tono(960), luego);
        let antes = packer.position;
        let s = saltos(&mut packer, luego);
        assert_eq!(u64::from(s[0]), 48_000 * 5 - antes);
    }

    #[test]
    fn un_final_a_medias_se_completa() {
        let inicio = Instant::now();
        let mut packer = Packer::new(64, inicio).expect("arranca");
        packer.add(&tono(300), inicio);
        packer.idle(inicio + Duration::from_millis(10));
        assert!(saltos(&mut packer, inicio).is_empty(), "aun puede llegar");
        packer.idle(inicio + TAIL);
        assert_eq!(saltos(&mut packer, inicio).len(), 1);
    }

    #[test]
    fn sin_captura_se_dice() {
        let (envia, mut recibe) = mpsc::channel(1);
        serve(
            || Box::new(nexus_audio::UnsupportedCapturer),
            &SoundControl::new(None),
            &envia,
        );
        assert!(matches!(recibe.try_recv(), Ok(SoundOutput::Broken { .. })));
    }

    #[test]
    fn con_poca_red_el_sonido_ocupa_menos() {
        assert_eq!(bitrate_for(None), 128);
        assert_eq!(bitrate_for(Some(2_000)), 64);
        assert_eq!(bitrate_for(Some(400)), 32);
    }
}
