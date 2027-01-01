//! Un PC que ya se usaba, para probar el instalador: una identidad y dos dispositivos en la
//! carpeta de la aplicacion. Lo usa `scripts/verificar-servicios.ps1`, en una maquina de
//! usar y tirar.
//!
//! ```text
//! casa_usada sembrar   # solo si la carpeta no tiene nada
//! casa_usada ver       # el equipo, y cada dispositivo con si puede entrar
//! ```

use nexus_core::device::{DeviceInfo, DevicePlatform, DeviceRole};
use nexus_core::{DeviceId, PermissionSet, Timestamp};
use nexus_host_core::store::DATABASE_FILE_NAME;
use nexus_host_core::{Store, data_directory, identity};
use nexus_security::{DeviceIdentity, DeviceRecord};

fn main() -> Result<(), Box<dyn std::error::Error>> {
    let folder = data_directory();
    if std::env::args().nth(1).as_deref() == Some("sembrar") {
        if identity::exists(&folder) {
            return Err("aqui ya hay un equipo".into());
        }
        identity::load_or_create(&folder)?;
        let store = Store::open(&folder.join(DATABASE_FILE_NAME))?;
        for name in ["Telefono", "Tableta"] {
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
            store.save_device(id, &record)?;
        }
    }
    println!("{}", identity::load_or_create(&folder)?.device_id());
    for (_, device) in Store::open(&folder.join(DATABASE_FILE_NAME))?.list_devices()? {
        println!("{} {}", device.info.display_name, device.is_active());
    }
    Ok(())
}
