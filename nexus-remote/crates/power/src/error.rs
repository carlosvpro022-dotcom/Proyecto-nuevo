//! Errores de las operaciones de energia.

use thiserror::Error;

/// Fallos al bloquear.
#[derive(Debug, Error, PartialEq, Eq)]
pub enum PowerError {
    /// Esta plataforma no tiene backend de energia.
    #[error("las operaciones de energia no estan implementadas en {platform}")]
    UnsupportedPlatform {
        /// Plataforma en la que se intento.
        platform: &'static str,
    },

    /// Fallo del sistema al ejecutar la operacion.
    #[error("el sistema rechazo la operacion: {0}")]
    System(String),
}

/// Resultado corto del crate.
pub type PowerResult<T> = Result<T, PowerError>;
