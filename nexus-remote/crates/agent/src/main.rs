//! El agente: un programa sin ventana que maneja el escritorio en el que corre.
//!
//! Lo lanza el Supervisor en la sesion de la persona. No admite opciones ni abre la red:
//! solo habla con el servicio que se llama como el nucleo, y si no es el, se va.

#![cfg_attr(
    all(not(debug_assertions), target_os = "windows"),
    windows_subsystem = "windows"
)]
// `deny` y no `forbid`: hay una llamada al sistema, la de los puntos por pulgada.
#![deny(unsafe_code)]

#[cfg(not(windows))]
fn main() {
    eprintln!("El agente de NEXUS REMOTE solo existe para Windows.");
    std::process::exit(1);
}

#[cfg(windows)]
fn main() -> std::process::ExitCode {
    use std::process::ExitCode;
    use std::sync::Arc;
    use std::time::Duration;

    use nexus_agent::{notice, serve, windows::enter};
    use nexus_host_core::desktop::LocalDesktop;
    use nexus_local_channel::Expected;
    use nexus_local_channel::names::{AGENT_PIPES, CORE_SERVICE};
    use windows::Win32::UI::HiDpi::{
        DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2, SetProcessDpiAwarenessContext,
    };

    /// Lo que se espera a que el nucleo abra la puerta.
    const PATIENCE: Duration = Duration::from_secs(30);

    log_to_file();
    // Sin esto, con la pantalla ampliada Windows daria otras medidas, y el raton iria a
    // otro sitio.
    // SAFETY: no recibe memoria nuestra, y se llama antes de crear ninguna ventana.
    #[allow(unsafe_code)]
    if let Err(error) =
        unsafe { SetProcessDpiAwarenessContext(DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2) }
    {
        tracing::warn!(%error, "las medidas de la pantalla pueden no ser las reales");
    }

    let runtime = match tokio::runtime::Runtime::new() {
        Ok(runtime) => runtime,
        Err(error) => {
            tracing::error!(%error, "no se puede empezar");
            return ExitCode::FAILURE;
        }
    };
    let core = Expected::Service(CORE_SERVICE.to_owned());
    let lanes = match runtime.block_on(enter(AGENT_PIPES, &core, PATIENCE)) {
        Ok(lanes) => lanes,
        Err(error) => {
            tracing::error!(%error, "no se puede hablar con el servicio");
            return ExitCode::FAILURE;
        }
    };
    tracing::info!("al servicio del nucleo");
    notice::start();
    let desktop = LocalDesktop {
        announcer: notice::announce,
        ..Default::default()
    };
    runtime.block_on(serve(Arc::new(desktop), lanes));
    tracing::info!("el nucleo se fue");
    // Algo que no termine no puede retener el programa.
    runtime.shutdown_timeout(Duration::from_secs(1));
    ExitCode::SUCCESS
}

/// Los registros, en la carpeta de la persona. Se guardan los de esta vez y la anterior.
#[cfg(windows)]
fn log_to_file() {
    let Some(base) = std::env::var_os("LOCALAPPDATA") else {
        return;
    };
    let folder = std::path::Path::new(&base).join("NexusRemote");
    let path = folder.join("agente.log");
    let _ = std::fs::create_dir_all(&folder);
    let _ = std::fs::rename(&path, folder.join("agente-anterior.log"));
    if let Ok(file) = std::fs::File::create(&path) {
        tracing_subscriber::fmt()
            .with_env_filter("info")
            .with_ansi(false)
            .with_writer(std::sync::Mutex::new(file))
            .init();
    }
}
