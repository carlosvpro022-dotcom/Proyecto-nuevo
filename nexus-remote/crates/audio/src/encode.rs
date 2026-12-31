//! Compresion del sonido con Opus, el formato que entienden todos los navegadores.

use crate::{AudioError, AudioResult};

/// Muestras de cada paquete y canal: veinte milisegundos a 48 kHz.
pub const FRAME_SAMPLES: usize = 960;

/// Lo mismo contando los dos canales, que van intercalados.
pub const FRAME_VALUES: usize = FRAME_SAMPLES * 2;

/// Lo mas que puede ocupar un paquete. Muy por encima de lo que sale a estas tasas.
const PACKET_MAX: usize = 1_275;

/// Comprime sonido estereo a 48 kHz.
#[derive(Debug)]
pub struct SoundEncoder {
    opus: opus::Encoder,
    kbps: u32,
}

impl SoundEncoder {
    /// Prepara el codificador a `kbps` kilobits por segundo.
    ///
    /// # Errors
    ///
    /// [`AudioError::System`] si Opus no arranca.
    pub fn new(kbps: u32) -> AudioResult<Self> {
        let opus = opus::Encoder::new(48_000, opus::Channels::Stereo, opus::Application::Audio)
            .map_err(|error| fallo(&error))?;
        let mut encoder = Self { opus, kbps: 0 };
        encoder.set_kbps(kbps)?;
        Ok(encoder)
    }

    /// Cambia la tasa. No hace nada si ya era esa.
    ///
    /// # Errors
    ///
    /// [`AudioError::System`] si Opus no la admite.
    pub fn set_kbps(&mut self, kbps: u32) -> AudioResult<()> {
        if kbps != self.kbps {
            let bits = i32::try_from(kbps.saturating_mul(1_000)).unwrap_or(i32::MAX);
            self.opus
                .set_bitrate(opus::Bitrate::Bits(bits))
                .map_err(|error| fallo(&error))?;
            self.kbps = kbps;
        }
        Ok(())
    }

    /// Comprime un paquete de [`FRAME_VALUES`] muestras.
    ///
    /// # Errors
    ///
    /// [`AudioError::System`] si no son tantas o Opus falla.
    pub fn encode(&mut self, frame: &[i16]) -> AudioResult<Vec<u8>> {
        self.opus
            .encode_vec(frame, PACKET_MAX)
            .map_err(|error| fallo(&error))
    }
}

fn fallo(error: &opus::Error) -> AudioError {
    AudioError::System(error.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Energia de una frecuencia en un canal.
    fn energia(muestras: &[i16], canal: usize, hz: f64) -> f64 {
        let (mut seno, mut coseno) = (0.0, 0.0);
        for (i, par) in muestras.as_chunks::<2>().0.iter().enumerate() {
            let fase = std::f64::consts::TAU * hz * i as f64 / 48_000.0;
            seno += f64::from(par[canal]) * fase.sin();
            coseno += f64::from(par[canal]) * fase.cos();
        }
        seno.hypot(coseno) / muestras.len() as f64
    }

    #[test]
    fn lo_que_sale_suena_igual_en_cada_canal() {
        let mut encoder = SoundEncoder::new(128).expect("arranca");
        let mut decoder = opus::Decoder::new(48_000, opus::Channels::Stereo).expect("arranca");
        let mut oido = Vec::new();
        let mut bytes = 0;
        for n in 0..50 {
            let frame: Vec<i16> = (0..FRAME_SAMPLES)
                .flat_map(|i| {
                    let t = (n * FRAME_SAMPLES + i) as f64 / 48_000.0;
                    [440.0, 1_000.0]
                        .map(|hz| ((std::f64::consts::TAU * hz * t).sin() * 8_000.0) as i16)
                })
                .collect();
            let paquete = encoder.encode(&frame).expect("comprime");
            bytes += paquete.len();
            let mut sale = vec![0; FRAME_VALUES];
            let muestras = decoder.decode(&paquete, &mut sale, false);
            assert_eq!(muestras.expect("descomprime"), FRAME_SAMPLES);
            // Los primeros milisegundos son de arranque.
            if n >= 5 {
                oido.extend(sale);
            }
        }
        assert!(energia(&oido, 0, 440.0) > 20.0 * energia(&oido, 0, 1_000.0));
        assert!(energia(&oido, 1, 1_000.0) > 20.0 * energia(&oido, 1, 440.0));
        // Un segundo a 128 kbps son 16 KB; sin comprimir serian 192.
        assert!(bytes < 24_000, "{bytes}");
    }

    #[test]
    fn un_paquete_incompleto_se_rechaza() {
        let mut encoder = SoundEncoder::new(64).expect("arranca");
        assert!(encoder.encode(&[0; 7]).is_err());
    }
}
