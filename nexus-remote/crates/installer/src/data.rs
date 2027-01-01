//! Llevar los datos de la aplicacion al servicio, y devolverlos.
//!
//! Al ir, lo de la aplicacion se queda donde esta: es la copia de seguridad. Al volver, lo
//! que manda es lo del servicio: si se reviviera lo de antes, un telefono al que se le
//! quito el acceso mientras tanto volveria a entrar.

use std::io::ErrorKind;
use std::path::{Path, PathBuf};

use nexus_core::device::{DeviceInfo, DevicePlatform, DeviceRole};
use nexus_core::{DeviceId, PermissionSet, Timestamp};
use nexus_host_core::store::DATABASE_FILE_NAME;
use nexus_host_core::{HostError, HostResult, Store, identity};
use nexus_keyvault::Vault;
use nexus_security::{DeviceIdentity, DevicePublicKey, DeviceRecord};
use serde_json::Value;

/// Lo que tenia la aplicacion.
pub struct Past {
    /// Quien era el equipo.
    pub identity: DeviceIdentity,
    /// Como se llaman los dispositivos que pueden entrar.
    pub devices: Vec<String>,
}

/// Copia los datos de `app` a `service`, menos la clave, que no puede ir por el disco.
/// `None` si la aplicacion no se habia usado nunca.
///
/// # Errors
///
/// Si no se pueden leer o copiar. `app` no cambia.
pub fn bring(app: &Path, service: &Path, vault: &dyn Vault) -> HostResult<Option<Past>> {
    // De un intento anterior que no termino.
    forget(service)?;
    if !identity::exists(app) {
        return Ok(None);
    }
    let identity = identity::load_or_create_with(app, vault)?.identity;
    let (from, to) = (
        app.join(DATABASE_FILE_NAME),
        service.join(DATABASE_FILE_NAME),
    );
    if from.exists() {
        Store::copy(&from, &to)?;
    }
    // Se abre ya la copia, que es donde se vera si esta version la entiende.
    let devices = names(&to)?;
    Ok(Some(Past { identity, devices }))
}

/// Como termino la vuelta.
#[derive(Debug, PartialEq, Eq)]
pub enum Return {
    /// La aplicacion tiene ahora lo del servicio, y lo que tenia antes esta en este archivo.
    Done { before: Option<PathBuf> },
    /// El servicio no es el equipo que era la aplicacion. Su clave solo la puede leer el,
    /// asi que no hay nada que devolver.
    Different,
    /// El servicio no llego a tener nada.
    Nothing,
}

/// Devuelve a `app` los datos de `service`, que no cambian.
///
/// # Errors
///
/// Si no se pueden leer o copiar.
pub fn give_back(service: &Path, app: &Path) -> HostResult<Return> {
    let Some(who) = identity::stored_id(service)? else {
        return Ok(Return::Nothing);
    };
    if identity::stored_id(app)? != Some(who) {
        return Ok(Return::Different);
    }
    let (from, to) = (
        service.join(DATABASE_FILE_NAME),
        app.join(DATABASE_FILE_NAME),
    );
    if !from.exists() {
        return Ok(Return::Done { before: None });
    }
    let fresh = app.join(format!("{DATABASE_FILE_NAME}.nuevo"));
    remove(&fresh)?;
    Store::copy(&from, &fresh)?;
    let before = if to.exists() {
        let named = |n: u32| app.join(format!("{DATABASE_FILE_NAME}.antes-de-quitar-{n}"));
        let before = (1..1000).map(named).find(|path| !path.exists());
        if let Some(before) = &before {
            Store::copy(&to, before)?;
        }
        before
    } else {
        None
    };
    remove_database(&to)?;
    std::fs::rename(&fresh, &to).map_err(|e| io(&to, e))?;
    names(&to)?;
    Ok(Return::Done { before })
}

/// El archivo con el que la entrada reconoce a este equipo, y a ningun otro. No lleva nada
/// secreto.
pub fn host_list(device_id: &Value, public_key: &Value) -> Option<Vec<u8>> {
    let id: DeviceId = device_id.as_str()?.parse().ok()?;
    let key = DevicePublicKey::from_hex(public_key.as_str()?).ok()?;
    let info = DeviceInfo {
        id,
        display_name: "Este equipo".to_owned(),
        platform: DevicePlatform::Windows,
        role: DeviceRole::Host,
        os_version: String::new(),
        app_version: env!("CARGO_PKG_VERSION").to_owned(),
    };
    let nothing = PermissionSet::empty();
    let record = DeviceRecord::new(info, key, nothing, false, Timestamp::now());
    serde_json::to_vec_pretty(&[record]).ok()
}

/// Borra lo que el servicio tenga guardado.
///
/// # Errors
///
/// Si algo no se puede borrar.
pub fn forget(service: &Path) -> HostResult<()> {
    remove(&service.join(identity::KEY_FILE_NAME))?;
    remove(&service.join(identity::ID_FILE_NAME))?;
    remove_database(&service.join(DATABASE_FILE_NAME))
}

fn names(database: &Path) -> HostResult<Vec<String>> {
    let devices = Store::open(database)?.list_devices()?;
    let active = devices.into_iter().filter(|(_, device)| device.is_active());
    Ok(active.map(|(_, device)| device.info.display_name).collect())
}

/// Con los dos archivos que `SQLite` pone a su lado: los de una base no valen para otra.
fn remove_database(path: &Path) -> HostResult<()> {
    for tail in ["", "-wal", "-shm"] {
        let mut name = path.as_os_str().to_owned();
        name.push(tail);
        remove(Path::new(&name))?;
    }
    Ok(())
}

fn remove(path: &Path) -> HostResult<()> {
    match std::fs::remove_file(path) {
        Err(error) if error.kind() != ErrorKind::NotFound => Err(io(path, error)),
        _ => Ok(()),
    }
}

fn io(path: &Path, source: std::io::Error) -> HostError {
    HostError::Io {
        path: path.display().to_string(),
        source,
    }
}

#[cfg(test)]
mod tests {
    use nexus_keyvault::PlainVault;

    use super::*;

    fn pair(dir: &Path, name: &str) -> DeviceId {
        let id = DeviceId::new();
        let info = DeviceInfo {
            id,
            display_name: name.to_owned(),
            platform: DevicePlatform::Ios,
            role: DeviceRole::Controller,
            os_version: "18".to_owned(),
            app_version: "0.1.0".to_owned(),
        };
        let key = DeviceIdentity::generate(id).public_key();
        let now = Timestamp::now();
        let record = DeviceRecord::new(info, key, PermissionSet::default(), true, now);
        open(dir).save_device(id, &record).unwrap();
        id
    }

    fn open(dir: &Path) -> Store {
        Store::open(&dir.join(DATABASE_FILE_NAME)).unwrap()
    }

    fn two() -> (tempfile::TempDir, tempfile::TempDir) {
        (tempfile::tempdir().unwrap(), tempfile::tempdir().unwrap())
    }

    /// Lo que hace el servicio al recibir la clave.
    fn adopt(dir: &Path, past: &Past) {
        let secret = past.identity.export_secret();
        let id = past.identity.device_id();
        identity::adopt(dir, id, secret.as_slice(), &PlainVault).unwrap();
    }

    #[test]
    fn a_device_revoked_in_the_service_does_not_come_back() {
        let (app, service) = two();
        let (app, service) = (app.path(), service.path());
        identity::load_or_create_with(app, &PlainVault).unwrap();
        let phone = pair(app, "Telefono");
        pair(app, "Tableta");

        let past = bring(app, service, &PlainVault).unwrap().unwrap();
        assert_eq!(past.devices.len(), 2);
        adopt(service, &past);
        let now = Timestamp::now();
        assert!(open(service).revoke_device(phone, now).unwrap());
        // La aplicacion sigue como estaba.
        assert!(open(app).load_device(phone).unwrap().unwrap().is_active());

        let Return::Done {
            before: Some(before),
        } = give_back(service, app).unwrap()
        else {
            panic!("no volvio")
        };
        assert!(!open(app).load_device(phone).unwrap().unwrap().is_active());
        assert_eq!(names(&app.join(DATABASE_FILE_NAME)).unwrap(), ["Tableta"]);
        assert_eq!(names(&before).unwrap().len(), 2);
        // Otra vez no pisa la copia anterior.
        let again = give_back(service, app).unwrap();
        assert!(matches!(again, Return::Done { before: Some(other) } if other != before));
    }

    #[test]
    fn another_computers_data_is_not_mixed() {
        let (app, service) = two();
        assert_eq!(
            give_back(service.path(), app.path()).unwrap(),
            Return::Nothing
        );
        identity::load_or_create_with(service.path(), &PlainVault).unwrap();
        assert_eq!(
            give_back(service.path(), app.path()).unwrap(),
            Return::Different
        );
        identity::load_or_create_with(app.path(), &PlainVault).unwrap();
        assert_eq!(
            give_back(service.path(), app.path()).unwrap(),
            Return::Different
        );
    }

    #[test]
    fn the_entry_only_knows_this_computer() {
        let identity = DeviceIdentity::generate(DeviceId::new());
        let id = Value::from(identity.device_id().to_string());
        let key = Value::from(identity.public_key().to_hex());
        let list: Vec<DeviceRecord> =
            serde_json::from_slice(&host_list(&id, &key).unwrap()).unwrap();
        assert_eq!(list.len(), 1);
        assert_eq!(list[0].public_key, identity.public_key());
        assert!(host_list(&id, &Value::Null).is_none());
        assert!(host_list(&Value::from("otro"), &key).is_none());
    }

    #[test]
    fn a_half_done_attempt_does_not_get_in_the_way() {
        let (app, service) = two();
        pair(service.path(), "De antes");
        assert!(
            bring(app.path(), service.path(), &PlainVault)
                .unwrap()
                .is_none()
        );
        assert!(!service.path().join(DATABASE_FILE_NAME).exists());

        identity::load_or_create_with(app.path(), &PlainVault).unwrap();
        pair(app.path(), "Telefono");
        for _ in 0..2 {
            let past = bring(app.path(), service.path(), &PlainVault)
                .unwrap()
                .unwrap();
            assert_eq!(past.devices, ["Telefono"]);
        }
    }
}
