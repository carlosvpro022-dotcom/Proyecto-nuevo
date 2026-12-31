//! Backends de plataforma para la captura de sonido.

#[cfg(windows)]
pub mod wasapi;

use crate::AudioCapturer;

/// Crea el backend que corresponde a esta plataforma.
///
/// Fuera de Windows devuelve uno que falla de forma explicita al arrancar.
#[must_use]
pub fn default_capturer() -> Box<dyn AudioCapturer> {
    #[cfg(windows)]
    {
        Box::new(wasapi::LoopbackCapturer::default())
    }
    #[cfg(not(windows))]
    {
        Box::new(crate::UnsupportedCapturer)
    }
}
