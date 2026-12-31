//! Captura lo que suena durante unos segundos y dice cuanto, sin guardar nada.
//!
//! Sirve para comprobar la captura en un Windows de verdad: `medir_sonido [segundos]`.

use std::time::{Duration, Instant};

use nexus_audio::{AudioError, FRAME_VALUES, SoundEncoder, default_capturer};
use nexus_core::Timestamp;

fn main() -> Result<(), AudioError> {
    let segundos = std::env::args()
        .nth(1)
        .and_then(|s| s.parse().ok())
        .unwrap_or(5);
    let mut capturer = default_capturer();
    capturer.start()?;
    println!("capturando con {}", capturer.name());
    let mut encoder = SoundEncoder::new(128)?;
    let fin = Instant::now() + Duration::from_secs(segundos);
    let mut muestras: Vec<i16> = Vec::new();
    while Instant::now() < fin {
        match capturer.read(Timestamp::now()) {
            Ok(buffer) => muestras.extend(
                buffer
                    .data
                    .as_chunks::<2>()
                    .0
                    .iter()
                    .map(|par| i16::from_le_bytes(*par)),
            ),
            Err(AudioError::WouldBlock) => std::thread::sleep(Duration::from_millis(5)),
            Err(error) => return Err(error),
        }
    }
    capturer.stop()?;

    let pico = |canal| {
        let del_canal = muestras.iter().skip(canal).step_by(2);
        del_canal.map(|m| m.unsigned_abs()).max().unwrap_or(0)
    };
    // Cruces por cero hacia arriba: con un tono puro, su frecuencia.
    let cruces = muestras
        .as_chunks::<2>()
        .0
        .windows(2)
        .filter(|par| par[0][0] < 0 && par[1][0] >= 0)
        .count();
    let mut bytes = 0;
    for frame in muestras.as_chunks::<FRAME_VALUES>().0 {
        bytes += encoder.encode(frame)?.len();
    }
    println!(
        "{} ms de sonido, pico {} y {} de 32767, {cruces} ciclos, {bytes} bytes comprimido",
        muestras.len() / 96,
        pico(0),
        pico(1),
    );
    Ok(())
}
