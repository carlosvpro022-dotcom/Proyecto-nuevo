//! El enlace con el servidor, que se recupera solo.
//!
//! Vive aparte de la sesion a proposito. El servidor hace falta para que dos
//! equipos se encuentren; una vez hablando entre ellos ya no pinta nada, y que
//! se reinicie no puede cortarle el escritorio a nadie. Por eso perder el
//! enlace es aqui una noticia mas, y no un error que tumbe a quien escucha.

use std::future::Future;
use std::pin::Pin;
use std::sync::Arc;
use std::time::Duration;

use nexus_core::DeviceInfo;
use nexus_core::protocol::signaling::{ClientToServer, ServerToClient};
use nexus_core::session::ReconnectPolicy;
use nexus_security::DeviceIdentity;
use nexus_transport::client::{Accepted, ConnectRequest, SignalingClient};
use nexus_transport::{IceConfiguration, LinkEvent, SignalingLink, TransportError};

use tokio::sync::watch;

use crate::admission;
use crate::runtime::{DeviceLookup, cambio};

/// Lo mas que puede tardar un intento de conexion entero.
///
/// Sin tope, una red que se traga los paquetes tendria el intento colgado
/// minutos, con el equipo ilocalizable aunque la red ya hubiera vuelto.
const CONNECT_LIMIT: Duration = Duration::from_secs(30);

/// Con que se presenta este equipo al servidor.
pub(crate) struct Presentation {
    pub url: String,
    pub device: DeviceInfo,
    pub enrollment_token: Option<String>,
    pub monitors: u8,
    pub identity: Arc<DeviceIdentity>,
    /// De donde sale a quien conoce este equipo.
    pub lookup: Arc<dyn DeviceLookup>,
}

/// Lo que va contando el enlace.
pub(crate) enum News {
    /// Conectado y declarado disponible.
    Up(IceConfiguration),
    /// Llego un mensaje.
    Message(Box<ServerToClient>),
    /// Se perdio, o no se pudo establecer. Se reintenta solo.
    Down {
        /// Que paso.
        detail: String,
        /// Cuanto se espera antes de reintentar.
        retry_in: Duration,
    },
    /// Se agotaron los reintentos: ya no habra mas noticias.
    GaveUp {
        /// Que paso la ultima vez.
        detail: String,
        /// Intentos consumidos.
        attempts: u32,
    },
}

type Attempt = Pin<Box<dyn Future<Output = Result<Connected, TransportError>> + Send>>;
type Connected = (SignalingClient, Accepted);

enum State {
    Waiting(Pin<Box<tokio::time::Sleep>>),
    Connecting(Attempt),
    Up(Box<SignalingClient>),
    /// Fallo un envio: se cuenta en la siguiente noticia.
    Broken(String),
    GaveUp,
}

/// El enlace con el servidor.
pub(crate) struct Uplink {
    who: Arc<Presentation>,
    link: SignalingLink,
    state: State,
    changes: watch::Receiver<u64>,
    /// Lo que sabe el servidor de a quien conoce este equipo se quedo viejo.
    stale: bool,
}

impl Uplink {
    /// Prepara el enlace. No conecta hasta que se le piden noticias.
    pub fn new(who: Presentation, policy: ReconnectPolicy) -> Self {
        let who = Arc::new(who);
        let changes = who.lookup.changes();
        let mut link = SignalingLink::with_policy(policy);
        let _ = link.apply(LinkEvent::ConnectRequested);
        Self {
            state: State::Connecting(Box::pin(connect(Arc::clone(&who)))),
            who,
            link,
            changes,
            stale: false,
        }
    }

    /// Espera la siguiente noticia, reconectando si hace falta.
    ///
    /// Se puede abandonar a medias y volver a llamar sin perder nada: lo que
    /// estuviera en marcha vive en `self` y no en esta espera. Es lo que
    /// permite escuchar el enlace y a la vez atender el raton.
    pub async fn next(&mut self) -> News {
        loop {
            // Se sale de `stale` solo cuando el envio termina: si esta espera
            // se abandona a medias, a la siguiente se repite entero.
            if self.stale && matches!(self.state, State::Up(_)) {
                self.tell_guests().await;
                continue;
            }
            match &mut self.state {
                State::Waiting(sleep) => {
                    sleep.as_mut().await;
                    let _ = self.link.apply(LinkEvent::RetryDue);
                    // Antes de leer la lista: lo que cambie despues se nota.
                    self.changes.mark_unchanged();
                    self.stale = false;
                    self.state = State::Connecting(Box::pin(connect(Arc::clone(&self.who))));
                }
                State::Connecting(attempt) => match attempt.as_mut().await {
                    Ok((client, accepted)) => {
                        let _ = self.link.apply(LinkEvent::SocketOpened);
                        let _ = self.link.apply(LinkEvent::Authenticated);
                        self.state = State::Up(Box::new(client));
                        return News::Up(accepted.ice);
                    }
                    Err(error) => return self.lost(error.to_string()),
                },
                State::Up(client) => tokio::select! {
                    () = cambio(&mut self.changes) => self.stale = true,
                    message = client.recv() => match message {
                        Ok(message) => return News::Message(Box::new(message)),
                        Err(error) => return self.lost(error.to_string()),
                    },
                },
                State::Broken(detail) => {
                    let detail = std::mem::take(detail);
                    return self.lost(detail);
                }
                State::GaveUp => std::future::pending().await,
            }
        }
    }

    /// Envia un mensaje, si hay enlace.
    ///
    /// Un fallo se cuenta tambien por [`Self::next`], asi que quien no pueda
    /// hacer nada al respecto puede ignorarlo aqui.
    pub async fn send(&mut self, message: ClientToServer) -> Result<(), TransportError> {
        // Primero lo que cambio. Al dispositivo que se acaba de autorizar se le
        // contesta cuando el servidor ya sabe que se le conoce: si no, su
        // primera peticion podria no pasar.
        if self.changes.has_changed().unwrap_or(false) {
            self.changes.mark_unchanged();
            self.stale = true;
        }
        if self.stale {
            self.tell_guests().await;
        }
        self.send_now(message).await
    }

    /// Le dice al servidor a quien conoce ahora este equipo.
    async fn tell_guests(&mut self) {
        if let Some(guests) = self.who.lookup.guests() {
            let message = ClientToServer::RegisterHost {
                monitor_count: self.who.monitors,
                guests: Some(guests),
            };
            // Si falla, el enlace se da por roto y al volver se dice entero.
            let _ = self.send_now(message).await;
        }
        self.stale = false;
    }

    async fn send_now(&mut self, message: ClientToServer) -> Result<(), TransportError> {
        let State::Up(client) = &mut self.state else {
            return Err(TransportError::Network(
                "no hay enlace con el servidor".to_owned(),
            ));
        };
        let sent = client.send(message).await;
        if let Err(error) = &sent {
            self.state = State::Broken(error.to_string());
        }
        sent
    }

    fn lost(&mut self, detail: String) -> News {
        if self.link.apply(LinkEvent::SocketClosed).is_ok() {
            let retry_in = self.link.current_backoff();
            self.state = State::Waiting(Box::pin(tokio::time::sleep(retry_in)));
            News::Down { detail, retry_in }
        } else {
            self.state = State::GaveUp;
            News::GaveUp {
                detail,
                attempts: self.link.attempts(),
            }
        }
    }
}

/// Un intento completo: conectar, autenticarse y declararse disponible.
async fn connect(who: Arc<Presentation>) -> Result<Connected, TransportError> {
    let attempt = async {
        let (mut client, accepted) = SignalingClient::connect(
            ConnectRequest {
                url: &who.url,
                device: &who.device,
                capabilities: &admission::host_capabilities(),
                enrollment_token: who.enrollment_token.as_deref(),
            },
            &who.identity,
        )
        .await?;
        client
            .register_host_knowing(who.monitors, who.lookup.guests())
            .await?;
        Ok((client, accepted))
    };
    tokio::time::timeout(CONNECT_LIMIT, attempt)
        .await
        .unwrap_or_else(|_| {
            Err(TransportError::Network(
                "el servidor no contesto a tiempo".to_owned(),
            ))
        })
}
