//! Una sesion que no se queda a medias, pase lo que pase.
//!
//! Cada prueba de aqui reproduce un fallo encontrado en la auditoria. El host
//! es el bucle del producto; lo que conduce la prueba es solo el otro extremo.

mod comun;

use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use comun::{
    Cable, Device, HostDeProducto, LadoControlador, STEP_TIMEOUT, TestServer, atender_senalizacion,
    enviar_candidato,
};
use nexus_core::protocol::Envelope;
use nexus_core::protocol::control::{ControlMessage, ControlRequest, HostEvent};
use nexus_core::protocol::input::{InputEvent, KeyState, PointerButton};
use nexus_core::protocol::signaling::{ClientToServer, ServerToClient};
use nexus_core::{
    CloseReason, DeviceId, Permission, PermissionSet, RequestId, SessionId, Timestamp,
};
use nexus_security::DeviceIdentity;
use nexus_security::registry::DeviceRecord;
use nexus_transport::client::SignalingClient;
use nexus_transport::peer::{CONTROL_CHANNEL, LinkPhase, PeerEvent, PeerRole, PeerSession};
use nexus_windows_host::HostService;
use nexus_windows_host::runtime::RuntimeEvent;

const TIMEOUT: Duration = Duration::from_secs(45);

/// Un controlador conectado al servidor, sin sesion todavia.
struct Cliente {
    device: Device,
    sig: SignalingClient,
    ice: nexus_transport::IceConfiguration,
}

/// Una sesion abierta y autenticada, vista desde el controlador.
struct Abierta {
    cliente: Cliente,
    peer: PeerSession,
    session_id: SessionId,
    host: DeviceId,
}

impl Cliente {
    async fn conectar(server: &TestServer, device: Device) -> Self {
        let (sig, aceptado) = device.connect_ok(server, None).await;
        Self {
            device,
            sig,
            ice: aceptado.ice,
        }
    }

    /// Pide sesion y espera a que el host la acepte.
    async fn pedir(&mut self, host: DeviceId, permisos: PermissionSet) -> SessionId {
        self.sig
            .send(ClientToServer::RequestSession {
                host_id: host,
                requested_permissions: permisos,
            })
            .await
            .expect("pide sesion");
        match self.sig.recv_timeout(STEP_TIMEOUT).await.expect("contesta") {
            ServerToClient::SessionAccepted { session_id, .. } => session_id,
            otro => panic!("deberia aceptarse, llego {otro:?}"),
        }
    }

    /// Lleva la sesion hasta que el host contesta por el canal de control, que
    /// es cuando de verdad esta abierta.
    async fn abrir(mut self, host: DeviceId, permisos: PermissionSet) -> Abierta {
        let session_id = self.pedir(host, permisos).await;
        let peer = PeerSession::open(&self.ice, PeerRole::Answerer)
            .await
            .expect("abre la conexion");
        let mut abierta = Abierta {
            cliente: self,
            peer,
            session_id,
            host,
        };
        tokio::time::timeout(TIMEOUT, abierta.hasta_poder_hablar())
            .await
            .expect("la sesion deberia abrirse");
        abierta
    }
}

impl Abierta {
    async fn hasta_poder_hablar(&mut self) {
        let identidad = self.cliente.device.duplicate_identity();
        let lado = LadoControlador {
            session_id: self.session_id,
            yo: self.cliente.device.id(),
            host: self.host,
            firmante: &identidad,
        };
        let mut insistir = tokio::time::interval(Duration::from_millis(100));
        let mut hay_canal = false;
        loop {
            tokio::select! {
                mensaje = self.cliente.sig.recv() => {
                    let mensaje = mensaje.expect("el servidor sigue ahi");
                    assert!(
                        atender_senalizacion(&mut self.cliente.sig, &self.peer, mensaje, &lado)
                            .await,
                        "el host cerro la sesion antes de abrirse"
                    );
                }
                evento = self.peer.next_event() => match evento.expect("la conexion vive") {
                    PeerEvent::LocalCandidate { candidate, sdp_mid } => {
                        enviar_candidato(
                            &mut self.cliente.sig, self.session_id, candidate, sdp_mid,
                        ).await;
                    }
                    PeerEvent::ChannelOpen { label } if label == CONTROL_CHANNEL => {
                        hay_canal = true;
                    }
                    PeerEvent::Message { label, .. } if label == CONTROL_CHANNEL => return,
                    _ => {}
                },
                // Lo que llega antes de comprobar la atadura se descarta, asi
                // que se repite hasta que contesta.
                _ = insistir.tick(), if hay_canal => self.mandar(ControlRequest::ListMonitors).await,
            }
        }
    }

    async fn mandar(&self, request: ControlRequest) {
        let raw = Envelope::new(ControlMessage::request(RequestId::FIRST, request))
            .encode()
            .expect("codifica");
        self.peer
            .send(CONTROL_CHANNEL, raw.as_bytes())
            .await
            .expect("envia por el canal de control");
    }

    /// Espera a un aviso del host por el canal de control.
    async fn aviso(&mut self) -> HostEvent {
        tokio::time::timeout(STEP_TIMEOUT, async {
            loop {
                if let PeerEvent::Message { data, .. } =
                    self.peer.next_event().await.expect("la conexion vive")
                    && let Ok(sobre) = Envelope::<ControlMessage>::decode(
                        std::str::from_utf8(&data).expect("texto"),
                    )
                    && let ControlMessage::Event(aviso) = sobre.payload
                {
                    return aviso;
                }
            }
        })
        .await
        .expect("el host deberia avisar")
    }

    /// Si el host contesta todavia a una peticion.
    async fn sigue_viva(&mut self) -> bool {
        self.mandar(ControlRequest::ListMonitors).await;
        let pregunta = async {
            while let Some(evento) = self.peer.next_event().await {
                if let PeerEvent::Message { data, .. } = evento
                    && String::from_utf8_lossy(&data).contains("monitors")
                {
                    return true;
                }
            }
            false
        };
        tokio::time::timeout(STEP_TIMEOUT, pregunta)
            .await
            .unwrap_or(false)
    }

    /// Espera a enterarse, por donde sea, de que la sesion acabo.
    async fn hasta_el_final(&mut self) -> Duration {
        let empezo = Instant::now();
        tokio::time::timeout(STEP_TIMEOUT, async {
            loop {
                tokio::select! {
                    mensaje = self.cliente.sig.recv() => {
                        if matches!(mensaje, Ok(ServerToClient::PeerGone { .. }) | Err(_)) {
                            return;
                        }
                    }
                    evento = self.peer.next_event() => {
                        if matches!(
                            evento,
                            None | Some(PeerEvent::Phase(LinkPhase::Closed | LinkPhase::Failed))
                        ) {
                            return;
                        }
                    }
                }
            }
        })
        .await
        .expect("la sesion deberia acabar");
        empezo.elapsed()
    }
}

fn emparejado(device: &Device, permisos: PermissionSet) -> DeviceRecord {
    DeviceRecord::new(
        device.info.clone(),
        device.identity.public_key(),
        permisos,
        true,
        Timestamp::now(),
    )
}

/// Salta los avisos que no interesan hasta el fin de la sesion.
///
/// Falla si por el camino el host pierde el enlace con el servidor: ninguna de
/// estas pruebas lo rompe, asi que seria un fallo que se llevo por delante mas
/// de lo que debia.
async fn fin_de(host: &mut HostDeProducto, session_id: SessionId) -> CloseReason {
    loop {
        match host.siguiente_evento().await {
            RuntimeEvent::SessionEnded {
                session_id: cual,
                reason,
                ..
            } => {
                assert_eq!(cual, session_id);
                return reason;
            }
            RuntimeEvent::LinkLost { detail, .. } => {
                panic!("la sesion se llevo por delante el enlace: {detail}")
            }
            _ => {}
        }
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn un_fallo_al_negociar_cierra_la_sesion_y_deja_atender_a_otra() {
    let server = TestServer::start().await;
    let ipad = Device::controller("iPad");
    let mut host =
        HostDeProducto::arrancar(&server, vec![emparejado(&ipad, PermissionSet::standard())]).await;
    let mut cliente = Cliente::conectar(&server, ipad).await;

    let session_id = cliente.pedir(host.id(), PermissionSet::standard()).await;
    cliente
        .sig
        .send(ClientToServer::Answer {
            session_id,
            sdp: "esto no es una respuesta".to_owned(),
        })
        .await
        .expect("envia la respuesta rota");

    assert_eq!(
        fin_de(&mut host, session_id).await,
        CloseReason::InternalError
    );
    // Al otro extremo se le dice que se acabo, no se le deja esperando.
    loop {
        match cliente.sig.recv_timeout(STEP_TIMEOUT).await.expect("avisa") {
            ServerToClient::PeerGone { .. } => break,
            ServerToClient::Offer { .. } | ServerToClient::IceCandidate { .. } => {}
            otro => panic!("se esperaba el fin, llego {otro:?}"),
        }
    }

    // Y el equipo queda libre: la misma conexion puede volver a pedir.
    let abierta = cliente.abrir(host.id(), PermissionSet::standard()).await;
    abierta.peer.close().await.expect("cierra");
    host.parar().await;
}

#[tokio::test(flavor = "multi_thread")]
async fn sin_poder_resolver_la_direccion_publica_se_cierra_solo_la_sesion() {
    let server = TestServer::start().await;
    let ipad = Device::controller("iPad");
    let mut host = HostDeProducto::arrancar_con_direccion(
        &server,
        vec![emparejado(&ipad, PermissionSet::standard())],
        "este-nombre-no-existe.invalid",
    )
    .await;
    let mut cliente = Cliente::conectar(&server, ipad).await;

    let session_id = cliente.pedir(host.id(), PermissionSet::standard()).await;
    assert_eq!(
        fin_de(&mut host, session_id).await,
        CloseReason::InternalError
    );
    match cliente.sig.recv_timeout(STEP_TIMEOUT).await.expect("avisa") {
        ServerToClient::PeerGone { .. } => {}
        otro => panic!("se esperaba el fin, llego {otro:?}"),
    }
    host.parar().await;
}

#[tokio::test(flavor = "multi_thread")]
async fn dejar_de_atender_cierra_la_sesion_en_orden() {
    let server = TestServer::start().await;
    let ipad = Device::controller("iPad");
    let mut host =
        HostDeProducto::arrancar(&server, vec![emparejado(&ipad, PermissionSet::standard())]).await;
    let mut abierta = Cliente::conectar(&server, ipad)
        .await
        .abrir(host.id(), PermissionSet::standard())
        .await;

    // Un boton pulsado que nadie va a soltar.
    abierta
        .mandar(ControlRequest::Input {
            event: InputEvent::PointerButton {
                button: PointerButton::Left,
                state: KeyState::Down,
            },
        })
        .await;
    comun::esperar("el boton pulsado", || {
        (!host.inyector.recorded().is_empty()).then_some(())
    })
    .await;
    assert_eq!(host.inyector.releases(), 0);

    host.pedir_que_pare();
    abierta.hasta_el_final().await;

    assert_eq!(
        fin_de(&mut host, abierta.session_id).await,
        CloseReason::HostPolicy
    );
    assert_eq!(host.inyector.releases(), 1, "lo pulsado se suelta");
    host.parar().await;
}

/// El servicio del host tal como lo usa el producto, con estos dispositivos ya
/// emparejados.
fn servicio_con(dispositivos: &[DeviceRecord]) -> Arc<Mutex<HostService>> {
    let servicio = HostService::open_ephemeral(DeviceIdentity::generate(DeviceId::new()))
        .expect("host en memoria");
    for record in dispositivos {
        servicio
            .store()
            .save_device(record.info.id, record)
            .expect("guarda el dispositivo");
    }
    Arc::new(Mutex::new(servicio))
}

/// Lo mas que puede tardar un corte en notarse en el otro extremo.
const CORTE: Duration = Duration::from_secs(1);

#[tokio::test(flavor = "multi_thread")]
async fn revocar_corta_la_sesion_abierta_en_menos_de_un_segundo() {
    let server = TestServer::start().await;
    let ipad = Device::controller("iPad");
    let servicio = servicio_con(&[emparejado(&ipad, PermissionSet::standard())]);
    let mut host = HostDeProducto::arrancar_con_servicio(&server, &servicio).await;
    let quien = ipad.id();
    let mut abierta = Cliente::conectar(&server, ipad)
        .await
        .abrir(host.id(), PermissionSet::standard())
        .await;

    servicio
        .lock()
        .expect("sin envenenar")
        .revoke_device(quien, Timestamp::now())
        .expect("revoca");
    let tardo = abierta.hasta_el_final().await;

    assert!(tardo < CORTE, "tardo {tardo:?}");
    assert_eq!(
        fin_de(&mut host, abierta.session_id).await,
        CloseReason::DeviceRevoked
    );
    host.parar().await;
}

#[tokio::test(flavor = "multi_thread")]
async fn borrar_un_dispositivo_tambien_corta_su_sesion() {
    let server = TestServer::start().await;
    let ipad = Device::controller("iPad");
    let servicio = servicio_con(&[emparejado(&ipad, PermissionSet::standard())]);
    let mut host = HostDeProducto::arrancar_con_servicio(&server, &servicio).await;
    let quien = ipad.id();
    let mut abierta = Cliente::conectar(&server, ipad)
        .await
        .abrir(host.id(), PermissionSet::standard())
        .await;

    servicio
        .lock()
        .expect("sin envenenar")
        .delete_device(quien)
        .expect("borra");

    match abierta.aviso().await {
        HostEvent::Closing { reason } => assert!(reason.contains("autorizacion"), "{reason}"),
        otro => panic!("deberia despedirse, llego {otro:?}"),
    }
    assert_eq!(
        fin_de(&mut host, abierta.session_id).await,
        CloseReason::DeviceRevoked
    );
    host.parar().await;
}

#[tokio::test(flavor = "multi_thread")]
async fn revocar_a_otro_no_toca_la_sesion_en_curso() {
    let server = TestServer::start().await;
    let ipad = Device::controller("iPad");
    let iphone = Device::controller("iPhone");
    let servicio = servicio_con(&[
        emparejado(&ipad, PermissionSet::standard()),
        emparejado(&iphone, PermissionSet::standard()),
    ]);
    let host = HostDeProducto::arrancar_con_servicio(&server, &servicio).await;
    let mut abierta = Cliente::conectar(&server, ipad)
        .await
        .abrir(host.id(), PermissionSet::standard())
        .await;

    servicio
        .lock()
        .expect("sin envenenar")
        .revoke_device(iphone.id(), Timestamp::now())
        .expect("revoca");
    tokio::time::sleep(Duration::from_millis(300)).await;

    assert!(abierta.sigue_viva().await);
    host.parar().await;
}

#[tokio::test(flavor = "multi_thread")]
async fn quitar_el_raton_se_nota_en_la_sesion_abierta() {
    let server = TestServer::start().await;
    let ipad = Device::controller("iPad");
    let servicio = servicio_con(&[emparejado(&ipad, PermissionSet::standard())]);
    let mut host = HostDeProducto::arrancar_con_servicio(&server, &servicio).await;
    let quien = ipad.id();
    let mut abierta = Cliente::conectar(&server, ipad)
        .await
        .abrir(host.id(), PermissionSet::standard())
        .await;
    let pulsar = || ControlRequest::Input {
        event: InputEvent::PointerButton {
            button: PointerButton::Left,
            state: KeyState::Down,
        },
    };
    abierta.mandar(pulsar()).await;
    comun::esperar("el boton pulsado", || {
        (host.inyector.recorded().len() == 1).then_some(())
    })
    .await;

    let mut menos = PermissionSet::standard();
    menos.revoke(Permission::ControlPointer);
    servicio
        .lock()
        .expect("sin envenenar")
        .set_device_permissions(quien, menos)
        .expect("cambia los permisos");

    match abierta.aviso().await {
        HostEvent::PermissionsChanged { permissions } => {
            assert!(!permissions.has(Permission::ControlPointer));
            assert!(permissions.has(Permission::ViewScreen));
        }
        otro => panic!("deberia avisar del cambio, llego {otro:?}"),
    }
    assert_eq!(host.inyector.releases(), 1, "el boton pulsado se suelta");

    abierta.mandar(pulsar()).await;
    assert!(abierta.sigue_viva().await, "la sesion sigue");
    assert_eq!(host.inyector.recorded().len(), 1, "el raton ya no obedece");

    // Devolverlo tambien vale en el acto.
    servicio
        .lock()
        .expect("sin envenenar")
        .set_device_permissions(quien, PermissionSet::full())
        .expect("cambia los permisos");
    match abierta.aviso().await {
        HostEvent::PermissionsChanged { permissions } => {
            assert!(permissions.has(Permission::ControlPointer));
            assert!(
                !permissions.has(Permission::LockWorkstation),
                "lo que no se pidio al abrir no se regala"
            );
        }
        otro => panic!("deberia avisar del cambio, llego {otro:?}"),
    }

    // Y el panel se entera de las dos cosas.
    let mut avisos = 0;
    while avisos < 2 {
        if let RuntimeEvent::PermissionsChanged { .. } = host.siguiente_evento().await {
            avisos += 1;
        }
    }
    host.parar().await;
}

#[tokio::test(flavor = "multi_thread")]
async fn sin_permiso_de_pantalla_la_sesion_se_acaba() {
    let server = TestServer::start().await;
    let ipad = Device::controller("iPad");
    let servicio = servicio_con(&[emparejado(&ipad, PermissionSet::standard())]);
    let mut host = HostDeProducto::arrancar_con_servicio(&server, &servicio).await;
    let quien = ipad.id();
    let mut abierta = Cliente::conectar(&server, ipad)
        .await
        .abrir(host.id(), PermissionSet::standard())
        .await;

    let mut ciego = PermissionSet::standard();
    ciego.revoke(Permission::ViewScreen);
    servicio
        .lock()
        .expect("sin envenenar")
        .set_device_permissions(quien, ciego)
        .expect("cambia los permisos");
    let tardo = abierta.hasta_el_final().await;

    assert!(tardo < CORTE, "tardo {tardo:?}");
    assert_eq!(
        fin_de(&mut host, abierta.session_id).await,
        CloseReason::HostPolicy
    );
    host.parar().await;
}

#[tokio::test(flavor = "multi_thread")]
async fn cortar_desde_el_panel_acaba_la_sesion_y_deja_volver_a_entrar() {
    let server = TestServer::start().await;
    let ipad = Device::controller("iPad");
    let mut host =
        HostDeProducto::arrancar(&server, vec![emparejado(&ipad, PermissionSet::standard())]).await;
    let mut abierta = Cliente::conectar(&server, ipad)
        .await
        .abrir(host.id(), PermissionSet::standard())
        .await;

    // Cortar otra sesion no toca esta.
    host.corte.cut(SessionId::new());
    assert!(abierta.sigue_viva().await);

    host.corte.cut(abierta.session_id);
    let tardo = abierta.hasta_el_final().await;
    assert!(tardo < CORTE, "tardo {tardo:?}");
    assert_eq!(
        fin_de(&mut host, abierta.session_id).await,
        CloseReason::HostPolicy
    );

    // Cortar no es revocar.
    let otra = abierta
        .cliente
        .abrir(host.id(), PermissionSet::standard())
        .await;
    otra.peer.close().await.expect("cierra");
    host.parar().await;
}

/// Un dispositivo que pierde la red vuelve solo. Lo que una persona corto
/// mientras tanto no puede reabrirse sin que nadie lo pida.
#[tokio::test(flavor = "multi_thread")]
async fn cortar_a_quien_no_se_puede_enterar_le_niega_la_vuelta_una_vez() {
    let server = TestServer::start().await;
    let ipad = Device::controller("iPad");
    let mut host =
        HostDeProducto::arrancar(&server, vec![emparejado(&ipad, PermissionSet::standard())]).await;
    let mut cliente = Cliente::conectar(&server, ipad).await;

    // Aceptada, y sin camino todavia: no hay por donde explicarle nada.
    let session_id = cliente.pedir(host.id(), PermissionSet::standard()).await;
    host.corte.cut(session_id);
    assert_eq!(fin_de(&mut host, session_id).await, CloseReason::HostPolicy);
    while !matches!(
        cliente.sig.recv_timeout(STEP_TIMEOUT).await,
        Ok(ServerToClient::PeerGone { .. })
    ) {}

    cliente
        .sig
        .send(ClientToServer::RequestSession {
            host_id: host.id(),
            requested_permissions: PermissionSet::standard(),
        })
        .await
        .expect("vuelve solo");
    let motivo = loop {
        match cliente
            .sig
            .recv_timeout(STEP_TIMEOUT)
            .await
            .expect("contesta")
        {
            ServerToClient::SessionRejected { reason, .. } => break reason,
            ServerToClient::SessionAccepted { .. } => panic!("no deberia volver a entrar solo"),
            _ => {}
        }
    };
    assert!(motivo.contains("una persona corto"), "{motivo}");

    // Quien lo pide a proposito, entra.
    let otra = cliente.abrir(host.id(), PermissionSet::standard()).await;
    otra.peer.close().await.expect("cierra");
    host.parar().await;
}

/// Salta los avisos que no interesan hasta uno que si.
async fn hasta(host: &mut HostDeProducto, mut es: impl FnMut(&RuntimeEvent) -> bool) {
    loop {
        let evento = host.siguiente_evento().await;
        assert!(
            !matches!(evento, RuntimeEvent::SessionEnded { .. }),
            "la sesion no deberia acabar: {evento:?}"
        );
        if es(&evento) {
            return;
        }
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn la_sesion_sobrevive_a_que_se_caiga_el_servidor() {
    let server = TestServer::start().await;
    let (cable, visto) = Cable::delante_de(&server).await;
    let ipad = Device::controller("iPad");
    let iphone = Device::controller("iPhone");
    let mut host = HostDeProducto::arrancar(
        &visto,
        vec![
            emparejado(&ipad, PermissionSet::standard()),
            emparejado(&iphone, PermissionSet::standard()),
        ],
    )
    .await;
    let mut abierta = Cliente::conectar(&visto, ipad)
        .await
        .abrir(host.id(), PermissionSet::standard())
        .await;

    // Se caen los dos enlaces a la vez, como al reiniciar el servidor.
    cable.cortar();
    hasta(&mut host, |e| matches!(e, RuntimeEvent::LinkLost { .. })).await;
    assert!(abierta.sigue_viva().await, "sin servidor");
    abierta
        .mandar(ControlRequest::Input {
            event: InputEvent::PointerButton {
                button: PointerButton::Left,
                state: KeyState::Down,
            },
        })
        .await;
    comun::esperar("el raton obedece sin servidor", || {
        (host.inyector.recorded().len() == 1).then_some(())
    })
    .await;

    // Vuelve el servidor: el equipo se vuelve a declarar solo, sin tocar nada.
    cable.poner();
    hasta(&mut host, |e| matches!(e, RuntimeEvent::Available { .. })).await;
    assert!(abierta.sigue_viva().await, "con el servidor de vuelta");

    // El servidor cree libre este equipo. No lo esta.
    let mut vecino = Cliente::conectar(&visto, iphone).await;
    vecino
        .sig
        .send(ClientToServer::RequestSession {
            host_id: host.id(),
            requested_permissions: PermissionSet::standard(),
        })
        .await
        .expect("pide");
    match vecino
        .sig
        .recv_timeout(STEP_TIMEOUT)
        .await
        .expect("contesta")
    {
        ServerToClient::SessionRejected { reason, .. } => {
            assert!(reason.contains("otra sesion"), "{reason}");
        }
        otro => panic!("deberia rechazarse, llego {otro:?}"),
    }
    assert!(abierta.sigue_viva().await, "tras rechazar a otro");

    // Y sin servidor que lo cuente, el final se nota por la propia conexion.
    let empezo = Instant::now();
    abierta.peer.close().await.expect("cierra");
    assert_eq!(
        fin_de(&mut host, abierta.session_id).await,
        CloseReason::PeerClosed
    );
    assert!(empezo.elapsed() < CORTE, "tardo {:?}", empezo.elapsed());
    let otra = vecino.abrir(host.id(), PermissionSet::standard()).await;
    otra.peer.close().await.expect("cierra");
    host.parar().await;
}

#[tokio::test(flavor = "multi_thread")]
async fn sin_servidor_tambien_se_puede_revocar_y_cortar() {
    let server = TestServer::start().await;
    let (cable, visto) = Cable::delante_de(&server).await;
    let ipad = Device::controller("iPad");
    let servicio = servicio_con(&[emparejado(&ipad, PermissionSet::standard())]);
    let mut host = HostDeProducto::arrancar_con_servicio(&visto, &servicio).await;
    let quien = ipad.id();
    let mut abierta = Cliente::conectar(&visto, ipad)
        .await
        .abrir(host.id(), PermissionSet::standard())
        .await;
    cable.cortar();
    hasta(&mut host, |e| matches!(e, RuntimeEvent::LinkLost { .. })).await;

    let empezo = Instant::now();
    servicio
        .lock()
        .expect("sin envenenar")
        .revoke_device(quien, Timestamp::now())
        .expect("revoca");
    match abierta.aviso().await {
        HostEvent::Closing { reason } => assert!(reason.contains("autorizacion"), "{reason}"),
        otro => panic!("deberia despedirse, llego {otro:?}"),
    }
    assert!(empezo.elapsed() < CORTE, "tardo {:?}", empezo.elapsed());
    host.parar().await;
}

#[tokio::test(flavor = "multi_thread")]
async fn el_mismo_dispositivo_que_vuelve_sustituye_a_su_sesion() {
    let server = TestServer::start().await;
    let ipad = Device::controller("iPad");
    let mut host =
        HostDeProducto::arrancar(&server, vec![emparejado(&ipad, PermissionSet::standard())]).await;
    let otra_vez = Device {
        identity: ipad.duplicate_identity(),
        info: ipad.info.clone(),
        capabilities: ipad.capabilities.clone(),
    };
    let mut primera = Cliente::conectar(&server, ipad)
        .await
        .abrir(host.id(), PermissionSet::standard())
        .await;

    // Entrar otra vez desplaza el enlace viejo, pero no la sesion...
    let cliente = Cliente::conectar(&server, otra_vez).await;
    assert!(primera.sigue_viva().await);

    // ...hasta que pide otra.
    let mut segunda = cliente.abrir(host.id(), PermissionSet::standard()).await;
    assert_eq!(
        fin_de(&mut host, primera.session_id).await,
        CloseReason::PeerClosed
    );
    assert!(segunda.sigue_viva().await);
    host.parar().await;
}

#[tokio::test(flavor = "multi_thread")]
async fn sin_abrirse_todavia_perder_el_servidor_si_la_cierra() {
    let server = TestServer::start().await;
    let (cable, visto) = Cable::delante_de(&server).await;
    let ipad = Device::controller("iPad");
    let mut host =
        HostDeProducto::arrancar(&visto, vec![emparejado(&ipad, PermissionSet::standard())]).await;
    let mut cliente = Cliente::conectar(&visto, ipad).await;
    let session_id = cliente.pedir(host.id(), PermissionSet::standard()).await;

    cable.cortar();

    loop {
        if let RuntimeEvent::SessionEnded {
            session_id: cual, ..
        } = host.siguiente_evento().await
        {
            assert_eq!(cual, session_id);
            break;
        }
    }
    cable.poner();
    hasta(&mut host, |e| matches!(e, RuntimeEvent::Available { .. })).await;
    host.parar().await;
}
