//! # Ser un servicio de Windows
//!
//! Lo que tienen en comun los servicios de NEXUS REMOTE (ADR-0026): hablar con el
//! administrador de servicios y dejar un registro que no crezca sin fin.
//!
//! - [`log`]: los registros, que tambien usa el agente.
//! - `manage`: instalarlos y quitarlos.
//! - `windows`: arrancar, parar y enterarse de los cambios de sesion.

// `deny` y no `forbid`: `windows.rs` llama a la API del sistema y lo levanta solo ahi.
#![deny(unsafe_code)]

pub mod log;
#[cfg(windows)]
pub mod manage;
#[cfg(windows)]
pub mod windows;

#[cfg(windows)]
pub use windows::{Events, Place, is_installed, open_as_admin, run};
