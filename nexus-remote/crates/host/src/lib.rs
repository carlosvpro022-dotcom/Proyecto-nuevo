//! # El host de NEXUS REMOTE, sin ventana
//!
//! Todo lo que el PC hace para atender a un dispositivo: identidad, emparejamiento,
//! permisos, historial, conexion y sesion. No sabe si lo arranca la aplicacion de
//! escritorio o un servicio de Windows (ADR-0026), y por eso esta aparte.
//!
//! - [`host`]: el equipo, sus dispositivos y el emparejamiento.
//! - [`store`]: la base de datos; [`identity`]: la clave del equipo.
//! - [`first_run`]: pasar de la aplicacion al servicio sin dejar de ser el mismo.
//! - [`supervisor`]: arrancar y parar; [`runtime`]: conectar y atender.
//! - [`desktop`]: lo que se ve y se maneja, aqui o en otro proceso.
//! - [`panel`]: lo que la ventana puede pedir; [`panel_link`]: pedirlo a un servicio.
//! - [`session`]: cada orden que llega, y si se permite.

#![forbid(unsafe_code)]

pub mod adapt;
pub mod admission;
pub mod courier;
pub mod cut;
pub mod desktop;
pub mod door;
pub mod error;
pub mod files;
pub mod first_run;
pub mod host;
pub mod identity;
pub mod instance;
pub mod panel;
pub mod panel_link;
pub mod runtime;
pub mod screen;
pub mod session;
pub mod signaling;
pub mod sound;
pub mod store;
pub mod supervisor;
pub mod system;
mod uplink;

pub use error::{HostError, HostResult, UiError};
pub use host::HostService;
pub use store::Store;

/// Nombre del directorio de datos dentro de la carpeta de la aplicacion.
pub const DATA_DIR_NAME: &str = "NexusRemote";

/// Directorio donde el host guarda su identidad y su base de datos.
///
/// En Windows es `%APPDATA%\NexusRemote`. En Linux, usado solo para
/// desarrollo, `$XDG_DATA_HOME/NexusRemote` o `~/.local/share/NexusRemote`.
#[must_use]
pub fn data_directory() -> std::path::PathBuf {
    let base = if cfg!(windows) {
        std::env::var_os("APPDATA").map(std::path::PathBuf::from)
    } else {
        std::env::var_os("XDG_DATA_HOME")
            .map(std::path::PathBuf::from)
            .or_else(|| {
                std::env::var_os("HOME")
                    .map(|home| std::path::PathBuf::from(home).join(".local/share"))
            })
    };

    base.unwrap_or_else(std::env::temp_dir).join(DATA_DIR_NAME)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_data_directory_ends_with_the_app_folder() {
        let dir = data_directory();
        assert!(
            dir.ends_with(DATA_DIR_NAME),
            "ruta inesperada: {}",
            dir.display()
        );
        assert!(dir.is_absolute(), "deberia ser absoluta: {}", dir.display());
    }
}
