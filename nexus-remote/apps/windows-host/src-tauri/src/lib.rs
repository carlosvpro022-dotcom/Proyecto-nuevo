//! # Host de NEXUS REMOTE para Windows
//!
//! Comparte la pantalla de este PC y acepta control desde los dispositivos
//! Apple previamente autorizados.
//!
//! ## Que funciona hoy
//!
//! - Identidad criptografica propia, persistente entre arranques
//!   ([`identity`]).
//! - Emparejamiento por QR, con la huella comparada y aprobada por una persona
//!   en el PC ([`host`]).
//! - Aceptar o no cada sesion de un dispositivo sin acceso desatendido
//!   ([`door`]).
//! - Lista blanca de dispositivos en `SQLite`, con permisos por dispositivo,
//!   revocacion e historial de sesiones ([`store`]).
//! - Autenticacion mutua de un dispositivo ya emparejado contra esa lista.
//! - Informacion real del equipo ([`system`]).
//! - Panel de escritorio sobre Tauri que muestra todo lo anterior
//!   ([`commands`]).
//!
//! ## Que falta y en que etapa
//!
//! El comando [`commands::feature_matrix`] devuelve la lista completa y la
//! interfaz la usa para no mostrar botones que no hacen nada. En resumen:
//! captura de pantalla y control de entrada en la etapa 2, conexion con el
//! servidor propio y WebRTC en la etapa 3, audio, archivos, portapapeles y
//! administracion del equipo en la etapa 5.

#![forbid(unsafe_code)]

pub mod adapt;
pub mod admission;
pub mod commands;
pub mod confirmation;
pub mod courier;
pub mod cut;
pub mod door;
pub mod error;
pub mod files;
pub mod host;
pub mod identity;
pub mod instance;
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

/// Cada cuanto se mira si otra copia pidio ver esta ventana.
const SHOW_POLL: std::time::Duration = std::time::Duration::from_millis(500);

/// Arranca la aplicacion de escritorio.
///
/// # Panics
///
/// Si el directorio de datos no se puede preparar o la base de datos local no
/// se puede abrir. Son fallos de los que el host no puede recuperarse: sin
/// identidad ni lista de dispositivos no hay nada que ofrecer, y arrancar una
/// ventana que no puede hacer nada seria peor que no arrancar.
pub fn run() {
    let data_dir = data_directory();
    tracing::info!(path = %data_dir.display(), "directorio de datos del host");

    let instance = match instance::Instance::acquire(&data_dir) {
        Ok(Some(instance)) => Some(instance),
        Ok(None) => {
            tracing::info!("ya hay una copia abierta: se le pide que ensene su ventana");
            if let Err(error) = instance::Instance::ask_other_to_show(&data_dir) {
                tracing::warn!(%error, "no se pudo avisar a la copia abierta");
            }
            return;
        }
        // Un disco que no admite bloqueos no debe dejar sin aplicacion.
        Err(error) => {
            tracing::warn!(%error, "no se pudo comprobar si hay otra copia abierta");
            None
        }
    };

    let service = HostService::open(&data_dir).unwrap_or_else(|error| {
        panic!(
            "no se pudo inicializar el host en {}: {error}.\n\
             Compruebe que la carpeta existe y es escribible.",
            data_dir.display()
        )
    });

    tracing::info!(
        device_id = %service.device_id(),
        fingerprint = %service.public_key().short_fingerprint(),
        "host listo"
    );

    let state = commands::AppState::new(service);

    tauri::Builder::default()
        .manage(state)
        .setup(|app| {
            commands::attend_if_configured(&tauri::Manager::state::<commands::AppState>(app));
            if let Some(instance) = instance {
                show_when_asked(app.handle().clone(), instance);
            }
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            commands::host_summary,
            commands::system_status,
            commands::list_devices,
            commands::open_pairing,
            commands::current_pairing,
            commands::cancel_pairing,
            commands::pending_requests,
            commands::approve_pairing,
            commands::refuse_pairing,
            commands::answer_session,
            commands::revoke_device,
            commands::delete_device,
            commands::set_device_profile,
            commands::set_signaling_url,
            commands::list_monitors,
            commands::engine_status,
            commands::check_signaling,
            commands::start_host,
            commands::stop_host,
            commands::cut_session,
            commands::set_attend_on_open,
            commands::runtime_status,
            commands::session_history,
            commands::refused_attempts,
            commands::set_network_exposure,
            commands::network_exposure,
            commands::set_shared_folders,
            commands::shared_folders,
            commands::pending_confirmation,
            commands::approve_confirmation,
            commands::refuse_confirmation,
            commands::feature_matrix,
            commands::permission_catalog,
        ])
        .build(tauri::generate_context!())
        .expect("fallo al arrancar la ventana de la aplicacion")
        .run(|app, event| {
            if matches!(event, tauri::RunEvent::Exit) {
                commands::stop_for_exit(&tauri::Manager::state::<commands::AppState>(app));
            }
        });
}

/// Ensena la ventana cuando alguien intenta abrir la aplicacion otra vez.
///
/// El hilo se queda con el bloqueo, que asi dura lo que dure la aplicacion.
fn show_when_asked(app: tauri::AppHandle, instance: instance::Instance) {
    std::thread::spawn(move || {
        loop {
            std::thread::sleep(SHOW_POLL);
            if !instance.show_requested() {
                continue;
            }
            for window in tauri::Manager::webview_windows(&app).values() {
                let _ = window.unminimize();
                let _ = window.show();
                let _ = window.set_focus();
            }
        }
    });
}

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
