//! La entrada como servicio: la pagina que abre el telefono y el servidor que lo pone en
//! contacto con el nucleo (ADR-0026).
//!
//! Es lo que da a la red, asi que es lo que menos sabe: ni claves, ni dispositivos, ni
//! nada de la persona. Solo escucha en este equipo; desde fuera se llega por Tailscale.

#![forbid(unsafe_code)]

#[cfg(any(windows, test))]
mod settings;

#[cfg(not(windows))]
fn main() {
    eprintln!("El servicio de entrada de NEXUS REMOTE solo existe para Windows.");
    std::process::exit(1);
}

#[cfg(windows)]
fn main() -> std::process::ExitCode {
    service::main()
}

#[cfg(windows)]
mod service {
    use std::path::PathBuf;
    use std::process::ExitCode;
    use std::sync::Arc;
    use std::time::Duration;

    use nexus_local_channel::names::ENTRY_SERVICE;
    use nexus_service::Events;
    use nexus_signaling::{AppState, serve};

    use crate::settings;

    /// Lo que se espera, al parar, a que se despidan los que estan conectados.
    const FAREWELL: Duration = Duration::from_secs(2);

    /// La crea el instalador, solo para esta cuenta: si no esta, no se empieza.
    fn folder() -> Result<PathBuf, String> {
        let data = std::env::var_os("ProgramData").ok_or("falta ProgramData")?;
        let folder = PathBuf::from(data).join("NexusRemote").join("entrada");
        if folder.is_dir() {
            Ok(folder)
        } else {
            Err(format!("no existe {}", folder.display()))
        }
    }

    pub fn main() -> ExitCode {
        if let Ok(folder) = folder() {
            nexus_service::log::start(&folder, "entrada");
        }
        match nexus_service::run(ENTRY_SERVICE, body) {
            Ok(()) => ExitCode::SUCCESS,
            Err(error) => {
                eprintln!("Esto lo arranca Windows como servicio, no una persona ({error}).");
                ExitCode::FAILURE
            }
        }
    }

    fn body(mut events: Events) -> Result<(), String> {
        let name = settings::name(std::env::args().skip(1))?;
        let program = std::env::current_exe().map_err(|e| e.to_string())?;
        let web = program.with_file_name("web");
        let config = settings::config(&name, &web, &folder()?)?;
        let address = config.bind_address;
        let state = Arc::new(AppState::open(config).map_err(|e| format!("los equipos: {e}"))?);
        let runtime = tokio::runtime::Runtime::new().map_err(|e| e.to_string())?;
        let result = runtime.block_on(async {
            let listener = tokio::net::TcpListener::bind(address)
                .await
                .map_err(|e| format!("el puerto {address}: {e}"))?;
            tracing::info!(%address, nombre = %name, "la entrada empieza");
            let (stop, stopped) = tokio::sync::oneshot::channel::<()>();
            let server = tokio::spawn(serve(listener, state, async {
                let _ = stopped.await;
            }));
            events.stopped().await;
            let _ = stop.send(());
            // Un telefono conectado no puede impedir que el servicio pare.
            let _ = tokio::time::timeout(FAREWELL, server).await;
            Ok(())
        });
        runtime.shutdown_background();
        tracing::info!("la entrada termina");
        result
    }
}
