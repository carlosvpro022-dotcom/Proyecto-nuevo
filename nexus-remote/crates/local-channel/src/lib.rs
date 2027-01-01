//! # Hablar entre procesos del mismo PC
//!
//! Los servicios y los agentes de NEXUS REMOTE (ADR-0026) son procesos distintos,
//! con cuentas distintas. Este canal es por donde hablan, y tiene tres barreras:
//!
//! 1. **Quien puede abrirlo.** La tuberia nombra las cuentas admitidas, rechaza la
//!    red y solo existe una vez, asi que nadie puede ponerse en su lugar.
//! 2. **Quien hay al otro lado.** Los dos extremos comprueban el proceso antes de
//!    leer o escribir un solo byte ([`Expected`]).
//! 3. **Que puede pedir.** Cada canal lleva sus dos listas cerradas de mensajes en
//!    el tipo ([`Channel`]). Lo que no esta en la lista no llega a existir.
//!
//! Las dos primeras son de Windows; la tercera se prueba en cualquier sistema.
//!
//! Por aqui pasaran teclas de una contrasena: los mensajes se borran de la memoria
//! al terminar y los errores nunca citan su contenido.

// `deny` y no `forbid`: `windows.rs` llama a la API del sistema y lo levanta solo ahi.
#![deny(unsafe_code)]

pub mod channel;
pub mod error;
pub mod names;
#[cfg(windows)]
pub mod windows;

pub use channel::Channel;
pub use error::{ChannelError, ChannelResult};
#[cfg(windows)]
pub use windows::{Expected, Listener, Sid, connect};
