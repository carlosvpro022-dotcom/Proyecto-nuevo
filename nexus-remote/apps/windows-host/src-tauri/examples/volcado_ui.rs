//! Vuelca a JSON lo que devolverian los comandos del host.
//!
//! Sirve para comprobar que el panel se dibuja correctamente con datos de
//! verdad, sin necesidad de abrir la ventana de Tauri. Se usa en el guion
//! `scripts/verificar-panel.mjs`, que carga el panel compilado en un navegador
//! e inyecta este volcado.
//!
//! Llama a las mismas funciones que los comandos (`build_host_summary`,
//! `to_summary`, `feature_matrix`, `permission_catalog`), asi que lo que se
//! verifica es el panel real con datos reales, no una maqueta.
//!
//! Uso:
//!
//! ```text
//! cargo run -p nexus-windows-host --example volcado_ui > panel.json
//! ```

use nexus_core::{DeviceId, DeviceInfo, DevicePlatform, DeviceRole, PermissionSet, Timestamp};
use nexus_security::DeviceIdentity;
use nexus_windows_host::HostService;
use nexus_windows_host::commands::{
    PendingRequests, SessionRequestView, build_host_summary, build_pairing_request,
    build_pairing_view, feature_matrix, permission_catalog, to_summary,
};
use nexus_windows_host::supervisor::permission_names;

fn describir(identity: &DeviceIdentity, name: &str, platform: DevicePlatform) -> DeviceInfo {
    DeviceInfo {
        id: identity.device_id(),
        display_name: name.to_owned(),
        platform,
        role: DeviceRole::Controller,
        os_version: "18.1".to_owned(),
        app_version: env!("CARGO_PKG_VERSION").to_owned(),
    }
}

fn main() -> Result<(), Box<dyn std::error::Error>> {
    // Host efimero: base de datos en memoria, identidad recien generada.
    let mut host = HostService::open_ephemeral(DeviceIdentity::generate(DeviceId::new()))?;
    host.set_signaling_url("wss://nexus.midominio.com/v1/signaling")?;

    let now = Timestamp::now();

    // Se emparejan dos dispositivos reales, recorriendo el flujo completo.
    for (name, platform, permissions, unattended) in [
        (
            "iPad Pro de Carlos",
            DevicePlatform::IpadOs,
            PermissionSet::full(),
            true,
        ),
        (
            "iPhone de Carlos",
            DevicePlatform::Ios,
            PermissionSet::standard(),
            false,
        ),
    ] {
        let identity = DeviceIdentity::generate(DeviceId::new());
        let id = host.open_pairing(permissions, unattended, now)?.id;
        let _espera = host.request_pairing(
            id,
            describir(&identity, name, platform),
            &identity.public_key().to_hex(),
            now,
        );
        host.approve_pairing(&identity.public_key().fingerprint(), now)?;
    }

    // Y queda uno esperando a que alguien compare la huella: es el aviso sin el
    // que nadie podria emparejar nada.
    let id = host.open_pairing(PermissionSet::standard(), false, now)?.id;
    let nuevo = DeviceIdentity::generate(DeviceId::new());
    let _espera = host.request_pairing(
        id,
        describir(&nuevo, "iPhone (navegador)", DevicePlatform::Ios),
        &nuevo.public_key().to_hex(),
        now,
    );
    let sesion = SessionRequestView {
        session_id: nexus_core::SessionId::new().to_string(),
        name: "iPhone de Carlos".to_owned(),
        permissions: permission_names(&PermissionSet::standard()),
        expires_at_ms: now.0 + 60_000,
    };

    compartir_carpetas(&mut host)?;

    // Una confirmacion pendiente de verdad, pedida a traves de la misma puerta
    // que usa el bucle del host. Asi la verificacion del panel comprueba que
    // el aviso se dibuja: sin aviso, nadie podria aprobar un apagado y la
    // confirmacion se quedaria esperando para siempre.
    let puerta = nexus_windows_host::confirmation::SharedConfirmations::new();
    puerta.request(
        nexus_core::protocol::control::PowerAction::Shutdown,
        Timestamp::now(),
    );
    let confirmacion = puerta.pending(Timestamp::now()).map(|p| {
        serde_json::json!({
            "id": p.id,
            "prompt": p.prompt,
            "action": "shutdown",
            "requested_at_ms": p.created_at.0,
        })
    });

    anotar_historial(&host, now)?;
    let devices: Vec<_> = host.list_devices()?.into_iter().map(to_summary).collect();
    let summary = build_host_summary(&mut host)?;

    let payload = serde_json::json!({
        "host_summary": summary,
        "system_status": nexus_windows_host::system::read_status(),
        "list_devices": devices,
        "feature_matrix": feature_matrix(),
        "engine_status": host.engine_status(),
        // En Linux la enumeracion falla a proposito; el volcado refleja ese
        // mismo caso, que es el que vera quien desarrolle aqui.
        "list_monitors": host.list_monitors().map(|layout| layout.0).unwrap_or_default(),
        "permission_catalog": permission_catalog(),
        // El bucle no esta en marcha en el volcado: lo que se comprueba es que
        // el panel pinta bien ese caso, que es el primero que vera cualquiera.
        "runtime_status": atendiendo(),
        "session_history": host.store().list_sessions(100)?,
        "refused_attempts": host.store().list_refusals(100)?,
        "network_exposure": {
            "udp_port": host.network_exposure()?.0,
            "public_endpoint": host.network_exposure()?.1,
        },
        "pending_confirmation": confirmacion,
        "shared_folders": host
            .shared_roots()?
            .into_iter()
            .map(|root| {
                serde_json::json!({
                    "label": root.label,
                    "path": root.path.to_string_lossy(),
                    "writable": root.writable,
                })
            })
            .collect::<Vec<_>>(),
        "current_pairing": build_pairing_view(&mut host, now)?,
        "pending_requests": PendingRequests {
            pairing: build_pairing_request(&mut host, now),
            session: Some(sesion),
        },
    });

    println!("{}", serde_json::to_string_pretty(&payload)?);
    Ok(())
}

/// Un equipo con una sesion en curso, que es cuando mas ensena el panel.
fn atendiendo() -> nexus_windows_host::supervisor::RuntimeStatus {
    nexus_windows_host::supervisor::RuntimeStatus {
        running: true,
        available: true,
        detail: "Sesion en curso.".to_owned(),
        active_session: Some(nexus_windows_host::supervisor::ActiveSession {
            session_id: "3f0c2b1e-6a51-4d0e-9a53-0d1f5a7c9b11".to_owned(),
            controller: "8b7f6c5d-1234-4abc-8def-0123456789ab".to_owned(),
            permissions: vec!["view_screen".to_owned(), "control_pointer".to_owned()],
            started_at_ms: nexus_core::Timestamp::now().0,
        }),
        sessions_served: 1,
        ..nexus_windows_host::supervisor::RuntimeStatus::stopped()
    }
}

/// Una sesion de cada clase de final, y dos intentos que no entraron.
fn anotar_historial(host: &HostService, now: Timestamp) -> Result<(), Box<dyn std::error::Error>> {
    use nexus_core::{CloseReason, SessionId};

    let store = host.store();
    let quien = host.list_devices()?[0].info.id;
    let hace = |minutos: u64| Timestamp(now.0 - minutos * 60_000);
    for (empezo, reason) in [
        (300, CloseReason::PeerClosed),
        (200, CloseReason::NetworkLost),
        (100, CloseReason::HostPolicy),
    ] {
        let sesion = SessionId::new();
        store.log_session_start(sesion, quien, hace(empezo), None)?;
        store.log_session_end(sesion, hace(empezo - 25), reason)?;
    }
    store.touch_device(quien, hace(100))?;
    for minutos in [52, 51, 50] {
        store.log_refusal(
            quien,
            hace(minutos),
            "nadie acepto la sesion en el PC a tiempo",
        )?;
    }
    store.log_refusal(
        DeviceId::new(),
        hace(10),
        "este dispositivo no esta emparejado",
    )?;
    Ok(())
}

fn compartir_carpetas(host: &mut HostService) -> Result<(), Box<dyn std::error::Error>> {
    // Dos carpetas compartidas de verdad, para que la pantalla de archivos se
    // dibuje con datos y no con el caso vacio. Se crean en la carpeta temporal
    // del sistema porque `set_shared_roots` comprueba que existan: el volcado
    // no puede inventarse rutas que el host rechazaria.
    let base = std::env::temp_dir().join("nexus-volcado-ui");
    let lectura = base.join("Documentos");
    let escritura = base.join("Intercambio");
    for dir in [&lectura, &escritura] {
        std::fs::create_dir_all(dir)?;
    }
    host.set_shared_roots(&[
        nexus_file_transfer::SharedRoot::read_only("Documentos", &lectura),
        nexus_file_transfer::SharedRoot::writable("Intercambio", &escritura),
    ])?;
    Ok(())
}
