//! # El agente
//!
//! Un servicio de Windows no tiene pantalla, ni raton, ni los archivos de nadie. El
//! agente si: corre en el escritorio de la persona, con su cuenta, y hace lo que el
//! servicio le pide por el canal local (ADR-0026, ADR-0027).
//!
//! - [`wire`]: lo unico que se pueden decir.
//! - [`remote`]: el lado del servicio. Un [`Desktop`](nexus_host_core::desktop::Desktop)
//!   como otro cualquiera, para el que una sesion no nota la diferencia.
//! - [`serve`]: el lado del agente, que lo cumple con el escritorio en el que corre.
//!
//! El agente **no decide**: los permisos y las carpetas compartidas los comprueba el
//! nucleo, y las rutas las vuelve a comprobar el agente contra esas carpetas.
//!
//! Hablan por cinco vias a la vez, para que nada espere por lo que no tiene que ver:
//! leer un archivo de una unidad lenta no puede parar el raton. Las cinco son un solo
//! enlace: si cae una, caen todas, y el agente suelta las teclas y se va.

// `deny` y no `forbid`: el icono de la barra de tareas llama a la API del sistema.
#![deny(unsafe_code)]

mod line;
#[cfg(windows)]
pub mod notice;
pub mod remote;
pub mod serve;
#[cfg(windows)]
pub mod windows;
pub mod wire;

pub use remote::RemoteDesktop;
pub use serve::serve;
pub use wire::{AgentLanes, CoreLanes, Stream};
