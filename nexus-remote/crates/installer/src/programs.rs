//! Los programas, en `Archivos de programa`, donde solo escribe un administrador.
//!
//! Actualizar es cambiarlos por otros, y este puede ser el unico camino para llegar al
//! equipo: los de antes se guardan al lado hasta que los nuevos demuestran que van.

use std::io::{self, ErrorKind};
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};

pub const CORE: &str = "nexus-nucleo.exe";
pub const SUPERVISOR: &str = "nexus-supervisor.exe";
pub const ENTRY: &str = "nexus-entrada.exe";
const AGENT: &str = "nexus-agente.exe";
/// La carpeta con la pagina que abre el telefono.
const PAGE: &str = "web";
/// Sin estos no hay nada que instalar.
const NEEDED: [&str; 5] = [CORE, SUPERVISOR, AGENT, ENTRY, PAGE];
pub const WINDOW: &str = "nexus-host.exe";
/// La ventana y lo que necesita, y este mismo programa, para poder quitarlo.
const ALSO: [&str; 3] = [WINDOW, "WebView2Loader.dll", "nexus-instalador.exe"];

/// Lo que se espera a que Windows suelte un programa que acaba de terminar.
const PATIENCE: Duration = Duration::from_secs(10);

pub struct Programs {
    folder: PathBuf,
    changed: Vec<&'static str>,
}

impl Programs {
    /// Deja los de `from` listos junto a los de `folder`, sin tocar todavia ninguno.
    pub fn prepare(from: &Path, folder: &Path) -> io::Result<Self> {
        let mut changed = Vec::new();
        for name in NEEDED {
            if !from.join(name).exists() {
                let what = format!("falta {name} junto al instalador");
                return Err(io::Error::new(ErrorKind::NotFound, what));
            }
        }
        std::fs::create_dir_all(folder)?;
        // Desde la propia carpeta no hay nada que cambiar.
        if from.canonicalize()? != folder.canonicalize()? {
            for name in NEEDED.into_iter().chain(ALSO) {
                if from.join(name).exists() {
                    gone(&fresh(folder, name))?;
                    copy(&from.join(name), &fresh(folder, name))?;
                    changed.push(name);
                }
            }
        }
        Ok(Self {
            folder: folder.to_owned(),
            changed,
        })
    }

    /// Cambia los de antes por los nuevos. Los servicios tienen que estar parados.
    pub fn swap(&self) -> io::Result<()> {
        for name in &self.changed {
            let (now, before) = (self.folder.join(name), before(&self.folder, name));
            gone(&before)?;
            if now.exists() {
                insist(|| std::fs::rename(&now, &before))?;
            }
            std::fs::rename(fresh(&self.folder, name), &now)?;
        }
        Ok(())
    }

    /// Vuelve a poner los de antes, donde los habia.
    pub fn undo(&self) -> io::Result<()> {
        for name in &self.changed {
            let before = before(&self.folder, name);
            if before.exists() {
                let now = self.folder.join(name);
                insist(|| gone(&now))?;
                std::fs::rename(before, now)?;
            }
            gone(&fresh(&self.folder, name))?;
        }
        Ok(())
    }

    /// Los nuevos van: los de antes sobran. Si alguno sigue abierto, se queda.
    pub fn keep(&self) {
        for name in &self.changed {
            let _ = gone(&before(&self.folder, name));
        }
    }
}

/// Borra los programas y la carpeta.
pub fn remove(folder: &Path) -> io::Result<()> {
    // Un programa abierto no se puede borrar, pero si cambiar de sitio.
    if let Ok(me) = std::env::current_exe()
        && me.parent() == Some(folder)
    {
        let aside = format!("nexus-instalador-{}.exe", std::process::id());
        std::fs::rename(&me, std::env::temp_dir().join(aside))?;
    }
    for name in NEEDED.into_iter().chain(ALSO) {
        for path in [folder.join(name), before(folder, name), fresh(folder, name)] {
            insist(|| gone(&path))?;
        }
    }
    match std::fs::remove_dir(folder) {
        Err(error) if error.kind() != ErrorKind::NotFound => Err(error),
        _ => Ok(()),
    }
}

fn fresh(folder: &Path, name: &str) -> PathBuf {
    folder.join(format!("{name}.nuevo"))
}

fn before(folder: &Path, name: &str) -> PathBuf {
    folder.join(format!("{name}.anterior"))
}

/// Un programa, o una carpeta entera.
fn copy(from: &Path, to: &Path) -> io::Result<()> {
    if !from.is_dir() {
        return std::fs::copy(from, to).map(|_| ());
    }
    std::fs::create_dir(to)?;
    for entry in std::fs::read_dir(from)? {
        let entry = entry?;
        copy(&entry.path(), &to.join(entry.file_name()))?;
    }
    Ok(())
}

fn gone(path: &Path) -> io::Result<()> {
    let removed = if path.is_dir() {
        std::fs::remove_dir_all(path)
    } else {
        std::fs::remove_file(path)
    };
    match removed {
        Err(error) if error.kind() != ErrorKind::NotFound => Err(error),
        _ => Ok(()),
    }
}

/// Un programa que acaba de terminar sigue ocupado un momento.
fn insist(what: impl Fn() -> io::Result<()>) -> io::Result<()> {
    let until = Instant::now() + PATIENCE;
    loop {
        match what() {
            Err(_) if Instant::now() < until => std::thread::sleep(Duration::from_millis(200)),
            other => return other,
        }
    }
}
