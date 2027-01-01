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
    adapt, admission, courier, cut, desktop, door, error, files, host, identity, instance, panel,
    panel_link, runtime, screen, session, signaling, sound, store, supervisor, system,
};

use panel::{Panel, PanelAnswer, PanelAsk};

/// Cada cuanto se mira si otra copia pidio ver esta ventana.
const SHOW_POLL: std::time::Duration = std::time::Duration::from_millis(500);

/// Con esto se abre la ventana que releva a otra: espera a que la otra se vaya.
pub(crate) const RELIEF: &str = "--relevo";

/// Quien contesta a la ventana.
pub enum Core {
    /// Esta misma aplicacion, como siempre.
    Here(Panel),
    /// El servicio, si esta instalado (ADR-0026).
    #[cfg(windows)]
    Service(panel_link::Remote),
}

impl Core {
    /// El servicio si lo hay. Si no, abre aqui el equipo guardado en `data_dir`.
    ///
    /// Nunca los dos: compartirian identidad y se echarian el uno al otro.
    fn find(data_dir: &std::path::Path) -> HostResult<Self> {
        #[cfg(windows)]
        if nexus_service::is_installed(nexus_local_channel::names::CORE_SERVICE) {
            tracing::info!("el nucleo es un servicio; esta ventana solo lo ensena");
            return Ok(Self::Service(panel_link::Remote::default()));
        }
        let service = HostService::open(data_dir)?;
        tracing::info!(
            device_id = %service.device_id(),
            fingerprint = %service.public_key().short_fingerprint(),
            "host listo"
        );
        let desktop = std::sync::Arc::new(desktop::LocalDesktop::default());
        Ok(Self::Here(Panel::new(
            service,
            desktop,
            panel::Folders::Seen,
        )))
    }

    /// El de esta aplicacion, si es el que contesta. Al servicio no hay que arrancarlo ni
    /// pararlo desde aqui.
    #[cfg_attr(not(windows), allow(clippy::unnecessary_wraps))]
    const fn here(&self) -> Option<&Panel> {
        match self {
            Self::Here(panel) => Some(panel),
            #[cfg(windows)]
            Self::Service(_) => None,
        }
    }

    async fn answer(&self, ask: PanelAsk) -> PanelAnswer {
        match self {
            Self::Here(panel) => panel.answer(ask).await,
            #[cfg(windows)]
            Self::Service(remote) => remote.answer(ask).await,
        }
    }
}

/// Ocupa la carpeta de datos. Si es un relevo, le da tiempo a la otra ventana a irse.
fn acquire(data_dir: &std::path::Path) -> HostResult<Option<instance::Instance>> {
    let relief = std::env::args().any(|arg| arg == RELIEF);
    let until = std::time::Instant::now() + std::time::Duration::from_secs(10);
    loop {
        let acquired = instance::Instance::acquire(data_dir)?;
        if acquired.is_some() || !relief || std::time::Instant::now() > until {
            return Ok(acquired);
        }
        std::thread::sleep(std::time::Duration::from_millis(100));
    }
}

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

    let instance = match acquire(&data_dir) {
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

    let core = Core::find(&data_dir).unwrap_or_else(|error| {
        panic!(
            "no se pudo inicializar el host en {}: {error}.\n\
             Compruebe que la carpeta existe y es escribible.",
            data_dir.display()
        )
    });

    tauri::Builder::default()
        .manage(core)
        .setup(|app| {
            let core = tauri::Manager::state::<Core>(app);
            if let Some(panel) = core.here() {
                tauri::async_runtime::block_on(panel.attend_if_configured());
            }
            if let Some(instance) = instance {
                show_when_asked(app.handle().clone(), instance);
            }
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            commands::panel,
            commands::reopen_as_admin,
            commands::system_status,
            commands::list_monitors,
            commands::engine_status,
            commands::feature_matrix,
            commands::permission_catalog,
        ])
        .build(tauri::generate_context!())
        .expect("fallo al arrancar la ventana de la aplicacion")
        .run(|app, event| {
            let core = tauri::Manager::state::<Core>(app);
            if matches!(event, tauri::RunEvent::Exit)
                && let Some(panel) = core.here()
            {
                panel.close();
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
