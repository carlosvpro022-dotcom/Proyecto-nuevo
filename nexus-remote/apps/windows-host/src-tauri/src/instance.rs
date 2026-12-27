//! Una sola aplicacion abierta por carpeta de datos.
//!
//! Dos copias a la vez compartirian identidad y base de datos: el servidor las
//! veria como el mismo equipo y cada una echaria a la otra una y otra vez.
//!
//! Se usa el bloqueo de archivos del sistema, no un archivo cuya existencia
//! signifique algo: si la aplicacion se cierra de golpe, el sistema suelta el
//! bloqueo solo y no hay nada que limpiar a mano.

use std::fs::{File, TryLockError};
use std::path::{Path, PathBuf};

use crate::error::{HostError, HostResult};

const LOCK_FILE: &str = "nexus-host.lock";
const SHOW_FILE: &str = "nexus-host.mostrar";

/// La prueba de que esta es la unica copia abierta. Al soltarla, deja paso.
#[derive(Debug)]
pub struct Instance {
    _lock: File,
    show: PathBuf,
}

impl Instance {
    /// Ocupa la carpeta de datos, o devuelve `None` si otra copia ya la tiene.
    ///
    /// # Errors
    ///
    /// [`HostError::Io`] si la carpeta no se puede crear o el archivo no se
    /// puede abrir. Un fallo no se confunde con "ya hay otra".
    pub fn acquire(data_dir: &Path) -> HostResult<Option<Self>> {
        let path = data_dir.join(LOCK_FILE);
        let io = |source| HostError::Io {
            path: path.display().to_string(),
            source,
        };
        std::fs::create_dir_all(data_dir).map_err(io)?;
        let lock = File::options()
            .create(true)
            .truncate(false)
            .write(true)
            .open(&path)
            .map_err(io)?;
        match lock.try_lock() {
            Ok(()) => {}
            Err(TryLockError::WouldBlock) => return Ok(None),
            Err(TryLockError::Error(source)) => return Err(io(source)),
        }
        let instance = Self {
            _lock: lock,
            show: data_dir.join(SHOW_FILE),
        };
        // Un aviso de la vez anterior ya no le interesa a nadie.
        let _ = instance.show_requested();
        Ok(Some(instance))
    }

    /// Pide a la copia que ya esta abierta que ensene su ventana.
    ///
    /// # Errors
    ///
    /// [`HostError::Io`] si no se puede escribir el aviso.
    pub fn ask_other_to_show(data_dir: &Path) -> HostResult<()> {
        let path = data_dir.join(SHOW_FILE);
        std::fs::write(&path, b"").map_err(|source| HostError::Io {
            path: path.display().to_string(),
            source,
        })
    }

    /// Si otra copia pidio ver la ventana desde la ultima vez que se pregunto.
    #[must_use]
    pub fn show_requested(&self) -> bool {
        std::fs::remove_file(&self.show).is_ok()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn la_segunda_copia_no_entra_y_avisa_a_la_primera() {
        let dir = tempfile::tempdir().expect("carpeta");
        let primera = Instance::acquire(dir.path())
            .expect("sin fallos")
            .expect("es la unica");
        assert!(!primera.show_requested());

        assert!(Instance::acquire(dir.path()).expect("sin fallos").is_none());
        Instance::ask_other_to_show(dir.path()).expect("avisa");

        assert!(primera.show_requested());
        assert!(!primera.show_requested(), "el aviso se atiende una vez");
    }

    #[test]
    fn al_cerrarse_la_primera_se_puede_abrir_otra() {
        let dir = tempfile::tempdir().expect("carpeta");
        drop(Instance::acquire(dir.path()).expect("sin fallos"));
        assert!(Instance::acquire(dir.path()).expect("sin fallos").is_some());
    }

    #[test]
    fn otra_carpeta_de_datos_es_otra_instancia() {
        let (a, b) = (
            tempfile::tempdir().expect("carpeta"),
            tempfile::tempdir().expect("carpeta"),
        );
        let _una = Instance::acquire(a.path()).expect("sin fallos").expect("a");
        assert!(Instance::acquire(b.path()).expect("sin fallos").is_some());
    }
}
