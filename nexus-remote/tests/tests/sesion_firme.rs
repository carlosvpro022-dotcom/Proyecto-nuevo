//! Una sesion que no se queda a medias, pase lo que pase.
//!
//! Cada prueba de aqui reproduce un fallo encontrado en la auditoria. El host
//! es el bucle del producto; lo que conduce la prueba es solo el otro extremo.

mod comun;

use std::time::{Duration, Instant};

use comun::{
    Device, HostDeProducto, LadoControlador, STEP_TIMEOUT, TestServer, atender_senalizacion,
    enviar_candidato,
};
use nexus_core::protocol::Envelope;
use nexus_core::protocol::control::{ControlMessage, ControlRequest};
use nexus_core::protocol::input::{InputEvent, KeyState, PointerButton};
use nexus_core::protocol::signaling::{ClientToServer, ServerToClient};
use nexus_core::{CloseReason, DeviceId, PermissionSet, RequestId, SessionId};
use nexus_security::registry::DeviceRecord;
use nexus_transport::client::SignalingClient;
use nexus_transport::peer::{CONTROL_CHANNEL, LinkPhase, PeerEvent, PeerRole, PeerSession};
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
        nexus_core::Timestamp::now(),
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
