//! El nucleo como servicio: habla con la red y decide, pero no toca nada.
//!
//! Corre con una cuenta propia y sin privilegios (ADR-0026). Lo que se ve y se maneja se
//! lo pide al agente que lanza el Supervisor; lo que se configura llega de la ventana.
//!
//! Aqui no hay reglas: estan en `nexus-host-core`, las mismas que usa la aplicacion.

#![forbid(unsafe_code)]

#[cfg(not(windows))]
fn main() {
    eprintln!("El servicio de NEXUS REMOTE solo existe para Windows.");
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

    use nexus_agent::RemoteDesktop;
    use nexus_agent::windows::follow_supervisor;
    use nexus_host_core::panel::{Folders, Panel};
    use nexus_host_core::panel_link::listen;
    use nexus_host_core::{HostService, first_run, identity};
    use nexus_local_channel::Sid;
    use nexus_local_channel::names::CORE_SERVICE;
    use nexus_service::Events;

    /// Lo que se espera, al parar, a lo que quede a medias.
    const FAREWELL: Duration = Duration::from_secs(2);

    /// Donde guarda la identidad, los dispositivos y el registro. La crea el instalador,
    /// solo para esta cuenta: si no esta, no se empieza.
    fn folder() -> Result<PathBuf, String> {
        let data = std::env::var_os("ProgramData").ok_or("falta ProgramData")?;
        let folder = PathBuf::from(data).join("NexusRemote").join("nucleo");
        if folder.is_dir() {
            Ok(folder)
        } else {
            Err(format!("no existe {}", folder.display()))
        }
    }

    pub fn main() -> ExitCode {
        if let Ok(folder) = folder() {
            nexus_service::log::start(&folder, "nucleo");
        }
        match nexus_service::run(CORE_SERVICE, body) {
            Ok(()) => ExitCode::SUCCESS,
            Err(error) => {
                eprintln!("Esto lo arranca Windows como servicio, no una persona ({error}).");
                ExitCode::FAILURE
            }
        }
    }

    fn body(mut events: Events) -> Result<(), String> {
        let owner = Sid::of_the_owner().map_err(|e| e.to_string())?;
        let folder = folder()?;
        let runtime = tokio::runtime::Runtime::new().map_err(|e| e.to_string())?;
        if !identity::exists(&folder) {
            tracing::info!("sin identidad todavia: se espera al instalador");
            let vault = nexus_keyvault::default_vault();
            let who = runtime.block_on(async {
                tokio::select! {
                    () = events.stopped() => None,
                    who = first_run::wait(&folder, vault.as_ref()) => Some(who),
                }
            });
            match who {
                None => return Ok(()),
                Some(who) => who.map_err(|e| format!("el instalador: {e}"))?,
            };
        }
        let host = HostService::open(&folder).map_err(|e| e.to_string())?;
        tracing::info!(equipo = %host.device_id(), "el nucleo empieza");
        // El enlace con el agente va en sus propios hilos: la red no lo hace esperar.
        let desktop = Arc::new(RemoteDesktop::new().map_err(|e| e.to_string())?);
        let attacher = desktop.attacher();
        let supervisor = desktop
            .runtime()
            .spawn(async move { follow_supervisor(&attacher).await });

        let panel = Arc::new(Panel::new(host, desktop, Folders::Unseen));
        let result = runtime.block_on(async {
            panel.attend_if_configured().await;
            tokio::select! {
                () = events.stopped() => Ok(()),
                // Ninguno de los dos termina si no es porque no puede seguir. Windows
                // vuelve a arrancar el servicio.
                over = supervisor => Err(format!("el canal del Supervisor: {over:?}")),
                over = listen(Arc::clone(&panel), owner) => Err(format!("la ventana: {over:?}")),
            }
        });
        panel.close();
        runtime.shutdown_timeout(FAREWELL);
        tracing::info!("el nucleo termina");
        result
    }
}
