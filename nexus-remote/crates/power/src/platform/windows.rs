//! Bloquear la sesion en Windows.

// Las llamadas a la API de Windows son intrinsecamente inseguras para Rust.
// Cada bloque `unsafe` de este archivo lleva su justificacion.
#![allow(unsafe_code)]

use nexus_core::protocol::control::PowerAction;
use windows::Win32::System::Shutdown::LockWorkStation;

use crate::control::PowerControl;
use crate::error::{PowerError, PowerResult};

/// Operaciones de energia en Windows.
#[derive(Debug, Default)]
pub struct WindowsPower;

impl WindowsPower {
    /// Crea el backend.
    #[must_use]
    pub const fn new() -> Self {
        Self
    }
}

impl PowerControl for WindowsPower {
    fn name(&self) -> &'static str {
        "windows"
    }

    fn execute(&mut self, action: PowerAction) -> PowerResult<()> {
        match action {
            // SEGURIDAD: no recibe punteros ni devuelve recursos que haya que liberar.
            PowerAction::Lock => {
                unsafe { LockWorkStation() }.map_err(|e| PowerError::System(e.to_string()))
            }
        }
    }
}
