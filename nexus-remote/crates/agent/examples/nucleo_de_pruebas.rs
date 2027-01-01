//! Un servicio que ocupa el sitio del nucleo para probar al Supervisor y a su agente.
//!
//! No es el producto: no habla con la red ni con ningun telefono. Hace con el escritorio
//! lo que haria una sesion y lo cuenta en `%ProgramData%\NexusRemote\nucleo\nucleo.log`,
//! que lee `scripts/verificar-servicios.ps1`. Solo para maquinas de usar y tirar.

#[cfg(not(windows))]
fn main() {
    eprintln!("solo para Windows");
}

#[cfg(windows)]
fn main() {
    let data = std::env::var_os("ProgramData").expect("falta ProgramData");
    let folder = std::path::Path::new(&data).join("NexusRemote/nucleo");
    nexus_service::log::start(&folder, "nucleo");
    nexus_service::run(nexus_local_channel::names::CORE_SERVICE, windows::body)
        .expect("lo arranca Windows");
}

#[cfg(windows)]
mod windows {
    use std::sync::Arc;
    use std::time::{Duration, Instant};

    use nexus_agent::RemoteDesktop;
    use nexus_agent::windows::follow_supervisor;
    use nexus_core::QualityProfile;
    use nexus_core::protocol::control::ControlResponse;
    use nexus_file_transfer::{AccessPolicy, SharedRoot};
    use nexus_host_core::desktop::Desktop;
    use nexus_host_core::screen::ScreenOutput;
    use nexus_input::ResolvedInput;
    use nexus_service::Events;

    /// La carpeta de la persona que se comparte. La prepara el guion.
    const SHARED: &str = r"C:\Users\Public\nexus-prueba";

    pub fn body(mut events: Events) -> Result<(), String> {
        let core = Arc::new(RemoteDesktop::new().map_err(|e| e.to_string())?);
        let attacher = core.attacher();
        let following = core.runtime().spawn(async move {
            follow_supervisor(&attacher)
                .await
                .map_err(|e| e.to_string())
        });
        let trying = {
            let core = Arc::clone(&core);
            std::thread::spawn(move || {
                for turn in 1..=u32::MAX {
                    while !core.is_attached() {
                        std::thread::sleep(Duration::from_millis(50));
                    }
                    match try_it(&core) {
                        Ok(what) => tracing::info!("VUELTA {turn} BIEN {what}"),
                        Err(why) => tracing::error!("VUELTA {turn} MAL {why}"),
                    }
                    while core.is_attached() {
                        std::thread::sleep(Duration::from_millis(50));
                    }
                    tracing::info!("VUELTA {turn} SIN AGENTE");
                }
            })
        };
        core.runtime().block_on(events.stopped());
        if following.is_finished() || trying.is_finished() {
            return Err("el nucleo de pruebas se rompio".to_owned());
        }
        Ok(())
    }

    fn try_it(core: &Arc<RemoteDesktop>) -> Result<String, String> {
        core.announce(Some("iPad de pruebas"));
        let monitors = core.monitors().ok_or("no se sabe que monitores hay")?;
        let mut injector = core.injector();
        for (x, y) in [(300, 200), (400, 250)] {
            injector
                .inject(&ResolvedInput::MoveCursor { x, y })
                .map_err(|e| format!("raton: {e}"))?;
        }
        let mut clipboard = core.clipboard();
        clipboard
            .write_text("del servicio: ñ €")
            .map_err(|e| format!("copiar: {e}"))?;
        let read = clipboard
            .read_text()
            .map_err(|e| format!("leer lo copiado: {e}"))?;
        if read != "del servicio: ñ €" {
            return Err("lo copiado no es lo mismo".to_owned());
        }
        let (frames, first) = screen(core)?;
        let file = file(core)?;
        Ok(format!(
            "monitores {} ({}x{}), fotogramas {frames} (primero a los {first:?}), archivo {file}",
            monitors.0.len(),
            monitors.0[0].width,
            monitors.0[0].height,
        ))
    }

    fn screen(core: &Arc<RemoteDesktop>) -> Result<(u32, Duration), String> {
        let (orders, inbox) = std::sync::mpsc::channel();
        let (outbox, mut frames) = tokio::sync::mpsc::channel(2);
        let served = Arc::clone(core);
        let start = Instant::now();
        let thread = std::thread::spawn(move || {
            served.serve_screen(0, &QualityProfile::default(), &inbox, &outbox);
        });
        let mut injector = core.injector();
        let mut first = None;
        let mut count: u32 = 0;
        while count < 10 {
            // Algo tiene que moverse para que haya fotogramas nuevos.
            let x = 100 + count.cast_signed() * 20;
            let _ = injector.inject(&ResolvedInput::MoveCursor { x, y: 100 });
            let next = core.runtime().block_on(async {
                tokio::time::timeout(Duration::from_secs(10), frames.recv()).await
            });
            match next {
                Ok(Some(ScreenOutput::Frame { keyframe, .. })) => {
                    if first.is_none() && !keyframe {
                        return Err("el primer fotograma no es completo".to_owned());
                    }
                    first.get_or_insert_with(|| start.elapsed());
                    count += 1;
                }
                Ok(Some(ScreenOutput::Refused { .. })) => {}
                Ok(Some(ScreenOutput::Broken { detail })) => return Err(detail),
                Ok(None) | Err(_) => return Err(format!("solo llegan {count} fotogramas")),
            }
        }
        drop((orders, frames));
        thread
            .join()
            .map_err(|_| "se rompio el hilo de la pantalla")?;
        Ok((count, first.unwrap_or_default()))
    }

    /// Lee por el agente lo que el servicio, con su cuenta, no puede leer.
    fn file(core: &RemoteDesktop) -> Result<&'static str, String> {
        let path = format!(r"{SHARED}\de-la-persona.txt");
        if std::fs::read(&path).is_ok() {
            return Err("el servicio puede leer los archivos de la persona".to_owned());
        }
        let mut files = core.files();
        files.set_policy(AccessPolicy::new(vec![SharedRoot::read_only(
            "Prueba", SHARED,
        )]));
        if !matches!(
            files.list(SHARED, 0),
            Ok(ControlResponse::DirListing { entries, .. }) if entries.len() == 1
        ) {
            return Err("no se ve la carpeta".to_owned());
        }
        if files.start_download(r"C:\Windows\win.ini").is_ok() {
            return Err("se puede leer fuera de la carpeta".to_owned());
        }
        let (_, mut download) = files
            .start_download(&path)
            .map_err(|e| format!("abrir: {}", e.message))?;
        let burst = download.source.read_burst(64 * 1024)?;
        files.end();
        if burst.bytes == 10 {
            Ok("leido por el agente y no por el servicio")
        } else {
            Err(format!("llegan {} bytes", burst.bytes))
        }
    }
}
