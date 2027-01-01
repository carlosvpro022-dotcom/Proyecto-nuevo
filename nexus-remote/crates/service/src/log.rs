//! Registros en un archivo, con tope.

use std::fs::{File, OpenOptions};
use std::io::{self, Write};
use std::path::{Path, PathBuf};
use std::sync::Mutex;

/// Lo que puede ocupar un archivo. Se guardan dos: el de ahora y el anterior.
const LIMIT: u64 = 5 * 1024 * 1024;

/// Manda los registros de este programa a `folder/name.log`, a partir de «info».
///
/// La carpeta tiene que existir ya, y ser de quien escribe. Aqui no se crea: un servicio
/// del sistema que aceptara la que encuentra, o la que hace donde cualquiera puede
/// adelantarse, escribiria donde otro quisiera.
///
/// Sin archivo no hay registros, pero el programa sigue: no saber por que fallo algo es
/// malo, y que no funcione nada por eso es peor.
pub fn start(folder: &Path, name: &str) {
    if let Ok(log) = Rotating::open(folder, name, LIMIT) {
        let _ = tracing_subscriber::fmt()
            .with_env_filter("info")
            .with_ansi(false)
            .with_writer(Mutex::new(log))
            .try_init();
    }
}

/// Un archivo que, al llenarse, pasa a ser el anterior y deja sitio a uno nuevo.
struct Rotating {
    path: PathBuf,
    before: PathBuf,
    file: File,
    size: u64,
    limit: u64,
}

impl Rotating {
    fn open(folder: &Path, name: &str, limit: u64) -> io::Result<Self> {
        let path = folder.join(format!("{name}.log"));
        let file = append(&path)?;
        Ok(Self {
            size: file.metadata()?.len(),
            before: folder.join(format!("{name}-anterior.log")),
            path,
            file,
            limit,
        })
    }
}

fn append(path: &Path) -> io::Result<File> {
    OpenOptions::new().create(true).append(true).open(path)
}

impl Write for Rotating {
    fn write(&mut self, line: &[u8]) -> io::Result<usize> {
        if self.size > 0 && self.size + line.len() as u64 > self.limit {
            // Si no se puede cambiar de archivo se sigue en el mismo: mejor uno grande
            // que ninguno.
            if std::fs::rename(&self.path, &self.before).is_ok() {
                self.file = append(&self.path)?;
            }
            self.size = 0;
        }
        self.file.write_all(line)?;
        self.size += line.len() as u64;
        Ok(line.len())
    }

    fn flush(&mut self) -> io::Result<()> {
        self.file.flush()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn it_does_not_make_the_folder() {
        let folder = tempfile::tempdir().unwrap();
        let missing = folder.path().join("no-esta");
        assert!(Rotating::open(&missing, "prueba", 100).is_err());
        assert!(!missing.exists());
    }

    #[test]
    fn it_continues_what_there_was_and_never_keeps_more_than_two_files() {
        let folder = tempfile::tempdir().unwrap();
        for turn in 0..3 {
            let mut log = Rotating::open(folder.path(), "prueba", 100).unwrap();
            for line in 0..20 {
                writeln!(log, "vuelta {turn} linea {line:02}").unwrap();
            }
        }
        let read = |name: &str| std::fs::read_to_string(folder.path().join(name)).unwrap();
        let (now, before) = (read("prueba.log"), read("prueba-anterior.log"));
        assert!(now.len() <= 100 && before.len() <= 100);
        assert!(now.ends_with("vuelta 2 linea 19\n"));
        // Juntos, sin huecos.
        let all = before + &now;
        let last: Vec<_> = all.lines().rev().take(6).collect();
        assert_eq!(last[5], "vuelta 2 linea 14");
        assert_eq!(std::fs::read_dir(folder.path()).unwrap().count(), 2);
    }
}
