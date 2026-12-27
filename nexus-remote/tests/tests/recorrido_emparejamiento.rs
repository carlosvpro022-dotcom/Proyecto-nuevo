//! Recorrido completo: de dispositivo desconocido a sesion abierta.
//!
//! El servidor es el de verdad, el host es el bucle del producto con su base de
//! datos, y el dispositivo pide permiso por la red como lo hara un iPhone. Lo
//! unico que pone la prueba es la persona que mira las dos pantallas.

mod comun;

use std::sync::{Arc, Mutex};

use comun::{Device, HostDeProducto, STEP_TIMEOUT, TestServer, esperar};
use nexus_core::protocol::signaling::{ClientToServer, PairingOutcome, ServerToClient};
use nexus_core::{DeviceId, PairingId, PermissionSet, Timestamp};
use nexus_security::DeviceIdentity;
use nexus_transport::client::SignalingClient;
use nexus_windows_host::HostService;
use nexus_windows_host::host::PairingRequest;
use nexus_windows_host::runtime::RuntimeEvent;

type Servicio = Arc<Mutex<HostService>>;

fn compartir(service: HostService, server: &TestServer) -> Servicio {
    service
        .set_signaling_url(&server.url)
        .expect("guarda la direccion");
    Arc::new(Mutex::new(service))
}

fn servicio(server: &TestServer) -> Servicio {
    let service = HostService::open_ephemeral(DeviceIdentity::generate(DeviceId::new()))
        .expect("el host debe arrancar");
    compartir(service, server)
}

/// Abre la ventana en el PC, como el boton del panel, y espera a que el
/// servidor lo sepa. Con un telefono de verdad, eso ocurre mientras se le apunta
/// al codigo.
async fn abrir(
    server: &TestServer,
    servicio: &Servicio,
    permisos: PermissionSet,
    desatendido: bool,
) -> PairingId {
    let ventana = servicio
        .lock()
        .expect("sin envenenar")
        .open_pairing(permisos, desatendido, Timestamp::now())
        .expect("abre el emparejamiento");
    esperar("que el servidor sepa del emparejamiento", || {
        server
            .state
            .shared()
            .auth
            .registry()
            .host_expects(ventana.host_id, ventana.id)
            .then_some(())
    })
    .await;
    ventana.id
}

async fn pedir(client: &mut SignalingClient, host_id: DeviceId, pairing_id: PairingId) {
    client
        .send(ClientToServer::RequestPairing {
            host_id,
            pairing_id,
        })
        .await
        .expect("pide emparejarse");
}

/// Lo que ve la persona en el PC cuando llega la peticion.
async fn aviso(servicio: &Servicio) -> PairingRequest {
    esperar("la peticion de emparejamiento", || {
        servicio
            .lock()
            .expect("sin envenenar")
            .pending_pairing(Timestamp::now())
    })
    .await
}

async fn resultado(client: &mut SignalingClient) -> PairingOutcome {
    match client.recv_timeout(STEP_TIMEOUT).await.expect("contesta") {
        ServerToClient::PairingResolved { outcome, .. } => outcome,
        otro => panic!("se esperaba el resultado, llego {otro:?}"),
    }
}

async fn pedir_sesion(client: &mut SignalingClient, host_id: DeviceId) -> ServerToClient {
    client
        .send(ClientToServer::RequestSession {
            host_id,
            requested_permissions: PermissionSet::full(),
        })
        .await
        .expect("pide sesion");
    client.recv_timeout(STEP_TIMEOUT).await.expect("contesta")
}

/// Empareja de principio a fin, comparando la huella como haria la persona.
async fn emparejar(
    server: &TestServer,
    servicio: &Servicio,
    client: &mut SignalingClient,
    device: &Device,
    host_id: DeviceId,
    permisos: PermissionSet,
) {
    let id = abrir(server, servicio, permisos.clone(), true).await;
    pedir(client, host_id, id).await;
    let peticion = aviso(servicio).await;
    assert_eq!(
        peticion.fingerprint_full,
        device.identity.public_key().fingerprint(),
        "el PC ensena la huella de la clave del dispositivo"
    );
    servicio
        .lock()
        .expect("sin envenenar")
        .approve_pairing(&peticion.fingerprint_full, Timestamp::now())
        .expect("se autoriza");
    match resultado(client).await {
        PairingOutcome::Approved { permissions } => assert_eq!(permissions, permisos),
        otro @ PairingOutcome::Refused { .. } => panic!("deberia aprobarse, llego {otro:?}"),
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn un_dispositivo_desconocido_se_empareja_y_entra_hasta_que_se_revoca() {
    let server = TestServer::start().await;
    let servicio = servicio(&server);
    let mut host = HostDeProducto::arrancar_con_servicio(&server, &servicio).await;
    let iphone = Device::controller("iPhone");
    let (mut client, _) = iphone.connect_ok(&server, None).await;

    match pedir_sesion(&mut client, host.id()).await {
        ServerToClient::SessionRejected { .. } => {}
        otro => panic!("sin emparejar no se entra, llego {otro:?}"),
    }

    emparejar(
        &server,
        &servicio,
        &mut client,
        &iphone,
        host.id(),
        PermissionSet::standard(),
    )
    .await;
    match pedir_sesion(&mut client, host.id()).await {
        ServerToClient::SessionAccepted {
            effective_permissions,
            ..
        } => {
            assert_eq!(
                effective_permissions,
                PermissionSet::standard(),
                "pide todo y recibe lo concedido al emparejar"
            );
        }
        otro => panic!("emparejado deberia entrar, llego {otro:?}"),
    }

    // El dispositivo se va, que es como termina una sesion, y vuelve.
    drop(client);
    let (mut client, _) = iphone.connect_ok(&server, None).await;

    // El bucle del host consulta la base en cada peticion, asi que revocar
    // surte efecto sin reiniciar nada.
    servicio
        .lock()
        .expect("sin envenenar")
        .revoke_device(iphone.id(), Timestamp::now())
        .expect("revoca");
    match pedir_sesion(&mut client, host.id()).await {
        ServerToClient::SessionRejected { .. } => {}
        otro => panic!("revocado no se entra, llego {otro:?}"),
    }
    // El dueno se entera de que lo intento: al revocado si se le deja llegar
    // hasta el PC, que es quien le dice que no y lo anota.
    loop {
        if let RuntimeEvent::SessionDecided {
            controller,
            accepted: false,
            ..
        } = host.siguiente_evento().await
            && controller == iphone.id()
        {
            break;
        }
    }
    host.parar().await;
}

#[tokio::test(flavor = "multi_thread")]
async fn sin_el_enlace_o_sin_la_persona_no_hay_emparejamiento() {
    let server = TestServer::start().await;
    let servicio = servicio(&server);
    let host = HostDeProducto::arrancar_con_servicio(&server, &servicio).await;
    let extrano = Device::controller("Portatil desconocido");
    let (mut client, _) = extrano.connect_ok(&server, None).await;

    // Con la ventana abierta pero sin conocer su identificador: ni molesta.
    let id = abrir(&server, &servicio, PermissionSet::full(), true).await;
    pedir(&mut client, host.id(), PairingId::new()).await;
    assert!(matches!(
        resultado(&mut client).await,
        PairingOutcome::Refused { .. }
    ));
    assert!(
        servicio
            .lock()
            .expect("sin envenenar")
            .pending_pairing(Timestamp::now())
            .is_none()
    );

    // Con el enlace, la persona ve que la huella no es la de su iPhone.
    pedir(&mut client, host.id(), id).await;
    let peticion = aviso(&servicio).await;
    let su_iphone = Device::controller("iPhone");
    assert_ne!(
        peticion.fingerprint,
        su_iphone.identity.public_key().short_fingerprint()
    );
    assert!(servicio.lock().expect("sin envenenar").refuse_pairing());
    assert!(matches!(
        resultado(&mut client).await,
        PairingOutcome::Refused { .. }
    ));
    assert!(
        servicio
            .lock()
            .expect("sin envenenar")
            .list_devices()
            .expect("lista")
            .is_empty()
    );
    host.parar().await;
}

#[tokio::test(flavor = "multi_thread")]
async fn el_emparejamiento_sobrevive_a_un_reinicio_del_host() {
    let server = TestServer::start().await;
    let temp = tempfile::tempdir().expect("carpeta temporal");
    let ipad = Device::controller("iPad Pro");
    let (mut client, _) = ipad.connect_ok(&server, None).await;

    let id = {
        let servicio = compartir(HostService::open(temp.path()).expect("arranca"), &server);
        let host = HostDeProducto::arrancar_con_servicio(&server, &servicio).await;
        let id = host.id();
        emparejar(
            &server,
            &servicio,
            &mut client,
            &ipad,
            id,
            PermissionSet::view_only(),
        )
        .await;
        host.parar().await;
        id
    };

    // Se cierra la aplicacion y se vuelve a abrir.
    let servicio = compartir(HostService::open(temp.path()).expect("rearranca"), &server);
    let host = HostDeProducto::arrancar_con_servicio(&server, &servicio).await;
    assert_eq!(host.id(), id, "la identidad del host no debe cambiar");
    match pedir_sesion(&mut client, id).await {
        ServerToClient::SessionAccepted { .. } => {}
        otro => panic!("sigue emparejado, llego {otro:?}"),
    }
    host.parar().await;
}

#[tokio::test(flavor = "multi_thread")]
async fn lo_que_pide_un_desconocido_no_llega_al_pc() {
    let server = TestServer::start().await;
    let servicio = servicio(&server);
    let mut host = HostDeProducto::arrancar_con_servicio(&server, &servicio).await;
    let extrano = Device::controller("Portatil desconocido");
    let (mut client, _) = extrano.connect_ok(&server, None).await;

    match pedir_sesion(&mut client, host.id()).await {
        ServerToClient::SessionRejected { .. } => {}
        otro => panic!("sin emparejar no se entra, llego {otro:?}"),
    }
    pedir(&mut client, host.id(), PairingId::new()).await;
    assert!(matches!(
        resultado(&mut client).await,
        PairingOutcome::Refused { .. }
    ));

    // Lo paro el servidor, y el PC no llego a verlo.
    let registro = server.audit_lines().join("\n");
    assert_eq!(registro.matches("sin pasar").count(), 2, "{registro}");
    assert!(!registro.contains("pedida por"), "{registro}");
    let visto = host.evento_pendiente();
    assert!(visto.is_none(), "{visto:?}");
    host.parar().await;
}
