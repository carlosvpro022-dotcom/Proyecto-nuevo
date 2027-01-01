//! # La ventana de NEXUS REMOTE en el PC
//!
//! Panel de escritorio sobre Tauri: ensena el estado, empareja, revoca y corta. Lo que
//! hace el trabajo esta en `nexus-host-core`, que no sabe nada de esta ventana y puede
//! arrancarlo tambien un servicio (ADR-0026).
//!
//! El comando [`commands::feature_matrix`] dice que funciona y que falta, y la interfaz
//! lo usa para no mostrar botones que no hacen nada.

#![forbid(unsafe_code)]

pub mod commands;

pub use nexus_host_core::{
    DATA_DIR_NAME, HostError, HostResult, HostService, Store, UiError, data_directory,
};
// El nucleo vive en `nexus-host-core`. Aqui se sigue llamando como siempre.
pub use nexus_host_core::{
    adapt, admission, courier, cut, desktop, door, error, files, host, identity, instance, runtime,
    screen, session, signaling, sound, store, supervisor, system,
};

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
