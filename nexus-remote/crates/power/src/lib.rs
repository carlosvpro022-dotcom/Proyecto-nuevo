//! # nexus-power
//!
//! Bloquear la sesion del equipo.
//!
//! Quien decide **si** se hace es el host, tras comprobar el permiso. Este crate
//! solo lo ejecuta. Reiniciar y apagar no estan: el propietario los excluyo.
//!
//! En Windows habla con la API de Win32. En el resto falla de forma explicita
//! en lugar de fingir que bloqueo algo.

// `deny` y no `forbid`: el backend de Windows necesita llamar a la API del
// sistema. El unico modulo que lo levanta es `platform::windows`, y alli cada
// bloque lleva su motivo.
#![deny(unsafe_code)]

pub mod control;
pub mod error;
pub mod platform;

pub use control::{PowerControl, RecordingPower, UnsupportedPower};
pub use error::{PowerError, PowerResult};
pub use platform::default_power;
