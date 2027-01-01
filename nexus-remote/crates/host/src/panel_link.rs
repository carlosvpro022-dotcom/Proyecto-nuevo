//! La ventana y el nucleo, cuando no estan en el mismo proceso.
//!
//! Cada peticion abre su conexion, pregunta una cosa y se va: una que tarda no hace
//! esperar a las demas, y no queda nada a medias que recordar.
//!
//! Hay dos puertas. Por la de la persona se puede mirar y **quitar** acceso; por la de los
//! administradores, ademas, **darlo** ([`PanelAsk::needs_admin`]). Cual es cual lo decide
//! Windows al abrirla, no lo que diga quien llama: un programa cualquiera que corra con la
//! cuenta de la persona no puede autorizar un telefono sin que ella acepte el aviso de
//! Windows.

use std::time::Duration;

use nexus_local_channel::{Channel, ChannelError, ChannelResult};
use tokio::io::{AsyncRead, AsyncWrite};

use crate::error::UiError;
use crate::panel::{Panel, PanelAnswer, PanelAsk};

/// Lo que puede ocupar una peticion.
const ASK_BYTES: u32 = 64 * 1024;
/// Lo que puede ocupar una respuesta: la mas larga es el historial.
const ANSWER_BYTES: u32 = 1024 * 1024;
/// Lo que se espera a que quien llega diga que quiere.
const ASK_PATIENCE: Duration = Duration::from_secs(5);

/// Por que puerta entro quien pide.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Door {
    /// La de la persona.
    Owner,
    /// La de los administradores.
    Admin,
}

/// Contesta a una peticion.
///
/// # Errors
///
/// Si no pregunta a tiempo, pregunta algo que no existe o se va sin la respuesta.
pub async fn serve_one<S>(stream: S, panel: &Panel, door: Door) -> ChannelResult<()>
where
    S: AsyncRead + AsyncWrite + Unpin,
{
    // La lista de entrada ocupa menos que la de salida: se usa el tope de cada una.
    let mut channel = Channel::<S, PanelAsk, PanelAnswer>::new(stream, ASK_BYTES);
    let asked = tokio::time::timeout(ASK_PATIENCE, channel.recv())
        .await
        .map_err(|_| std::io::Error::from(std::io::ErrorKind::TimedOut))?;
    let Some(ask) = asked? else {
        return Ok(());
    };
    let answer = if door == Door::Owner && ask.needs_admin() {
        Err(needs_admin())
    } else {
        panel.answer(ask).await
    };
    channel.with_limit(ANSWER_BYTES).send(&answer).await
}

/// Pregunta por una conexion ya abierta.
///
/// # Errors
///
/// Los del nucleo, o `service` si no contesta.
pub async fn ask_one<S>(stream: S, ask: &PanelAsk) -> PanelAnswer
where
    S: AsyncRead + AsyncWrite + Unpin,
{
    let mut channel = Channel::<S, PanelAnswer, PanelAsk>::new(stream, ANSWER_BYTES);
    channel.send(ask).await.map_err(|e| no_service(&e))?;
    match channel.recv().await {
        Ok(Some(answer)) => answer,
        Ok(None) => Err(no_service(&ChannelError::Truncated)),
        Err(error) => Err(no_service(&error)),
    }
}

fn needs_admin() -> UiError {
    UiError {
        code: "needs_admin".to_owned(),
        message: "Este cambio da acceso al equipo: hace falta permiso de administrador.".to_owned(),
    }
}

fn no_service(error: &ChannelError) -> UiError {
    UiError {
        code: "service".to_owned(),
        message: format!("El servicio de NEXUS REMOTE no contesta: {error}"),
    }
}

#[cfg(windows)]
pub use pipes::{Remote, listen};

#[cfg(windows)]
mod pipes {
    use std::convert::Infallible;
    use std::io::ErrorKind;
    use std::sync::Arc;
    use std::time::Duration;

    use nexus_local_channel::names::{PANEL_ADMIN_PIPE, PANEL_PIPE};
    use nexus_local_channel::{ChannelError, ChannelResult, Expected, Listener, Sid, connect};
    use tokio::sync::Semaphore;

    use super::{Door, ask_one, needs_admin, no_service, serve_one};
    use crate::panel::{Panel, PanelAnswer, PanelAsk, SharedFolder};

    /// Peticiones a la vez, por puerta. La ventana no pasa de media docena.
    const AT_ONCE: usize = 16;
    /// Lo que espera la ventana a que el servicio le abra.
    const PATIENCE: Duration = Duration::from_secs(3);

    /// Atiende a las ventanas de `owner` y de los administradores, sin fin.
    ///
    /// # Errors
    ///
    /// Si alguna de las dos puertas deja de poder abrirse.
    pub async fn listen(panel: Arc<Panel>, owner: Sid) -> ChannelResult<Infallible> {
        let (owner, admins) = ([owner], [Sid::administrators()]);
        tokio::try_join!(
            one_door(&panel, PANEL_PIPE, &owner, Door::Owner),
            one_door(&panel, PANEL_ADMIN_PIPE, &admins, Door::Admin),
        )
        .map(|(never, _)| never)
    }

    async fn one_door(
        panel: &Arc<Panel>,
        name: &str,
        allowed: &[Sid],
        door: Door,
    ) -> ChannelResult<Infallible> {
        let mut listener = Listener::open_when_free(name, allowed).await;
        let places = Arc::new(Semaphore::new(AT_ONCE));
        loop {
            // Nadie lo cierra, asi que siempre hay sitio antes o despues.
            let place = Arc::clone(&places).acquire_owned().await;
            let pipe = listener.accept_allowed().await?;
            let panel = Arc::clone(panel);
            tokio::spawn(async move {
                let _place = place;
                if let Err(error) = serve_one(pipe, &panel, door).await {
                    tracing::warn!(?door, %error, "una peticion de la ventana se quedo a medias");
                }
            });
        }
    }

    /// El nucleo cuando es un servicio, visto desde la ventana.
    #[derive(Debug)]
    pub struct Remote {
        server: Expected,
        names: [String; 2],
    }

    impl Default for Remote {
        fn default() -> Self {
            Self::new(
                Expected::Service(nexus_local_channel::names::CORE_SERVICE.to_owned()),
                [PANEL_PIPE.to_owned(), PANEL_ADMIN_PIPE.to_owned()],
            )
        }
    }

    impl Remote {
        /// El que atiende en `names` (la puerta de la persona y la de los
        /// administradores), si es `server`.
        #[must_use]
        pub const fn new(server: Expected, names: [String; 2]) -> Self {
            Self { server, names }
        }

        /// Se lo pide al servicio.
        ///
        /// # Errors
        ///
        /// Los del nucleo; `needs_admin` si hay que abrir la ventana como administrador, y
        /// `service` si el servicio no contesta.
        pub async fn answer(&self, ask: PanelAsk) -> PanelAnswer {
            if let PanelAsk::SetSharedFolders { folders } = &ask {
                // El servicio no ve las carpetas de la persona: las mira esta ventana.
                let roots: Vec<_> = folders.iter().cloned().map(SharedFolder::into).collect();
                crate::host::check_folders(&roots)?;
            }
            let [owner, admins] = &self.names;
            let first = if ask.needs_admin() { admins } else { owner };
            let pipe = match connect(first, &self.server, PATIENCE).await {
                Err(error) if denied(&error) && ask.needs_admin() => return Err(needs_admin()),
                // Un administrador que entro con otra cuenta solo tiene su puerta.
                Err(error) if denied(&error) => connect(admins, &self.server, PATIENCE).await,
                other => other,
            };
            ask_one(pipe.map_err(|e| no_service(&e))?, &ask).await
        }
    }

    fn denied(error: &ChannelError) -> bool {
        matches!(error, ChannelError::Io(e) if e.kind() == ErrorKind::PermissionDenied)
    }
}

#[cfg(test)]
mod tests {
    use std::sync::Arc;

    use nexus_core::DeviceId;
    use nexus_security::DeviceIdentity;

    use super::*;
    use crate::HostService;
    use crate::desktop::LocalDesktop;
    use crate::panel::Folders;

    fn panel() -> Panel {
        let host = HostService::open_ephemeral(DeviceIdentity::generate(DeviceId::new()));
        let desktop = Arc::new(LocalDesktop::default());
        Panel::new(host.unwrap(), desktop, Folders::Unseen)
    }

    async fn through(panel: &Panel, door: Door, ask: &PanelAsk) -> PanelAnswer {
        let (here, there) = tokio::io::duplex(256);
        let (served, answer) = tokio::join!(serve_one(there, panel, door), ask_one(here, ask));
        served.unwrap();
        answer
    }

    fn url() -> PanelAsk {
        PanelAsk::SetSignalingUrl {
            url: "wss://casa.midominio.com/v1/signaling".to_owned(),
        }
    }

    #[tokio::test]
    async fn only_the_admin_door_gives_access() {
        let panel = panel();
        let refused = through(&panel, Door::Owner, &url()).await.unwrap_err();
        assert_eq!(refused.code, "needs_admin");
        let summary = through(&panel, Door::Owner, &PanelAsk::HostSummary).await;
        assert!(summary.unwrap()["signaling_url"].is_null());

        through(&panel, Door::Admin, &url()).await.unwrap();
        let summary = through(&panel, Door::Owner, &PanelAsk::HostSummary).await;
        assert_eq!(
            summary.unwrap()["signaling_url"],
            "wss://casa.midominio.com/v1/signaling"
        );
        // Lo que falla por otra cosa llega con su motivo.
        let bad = PanelAsk::RevokeDevice {
            device_id: "no-es".to_owned(),
        };
        let error = through(&panel, Door::Owner, &bad).await.unwrap_err();
        assert_eq!(error.code, "invalid_input");
    }

    #[tokio::test]
    async fn a_service_that_hangs_up_is_told_as_such() {
        let (here, there) = tokio::io::duplex(256);
        drop(there);
        let error = ask_one(here, &PanelAsk::HostSummary).await.unwrap_err();
        assert_eq!(error.code, "service");
    }

    #[tokio::test(start_paused = true)]
    async fn who_says_nothing_is_not_waited_for_ever() {
        let (_here, there) = tokio::io::duplex(256);
        assert!(serve_one(there, &panel(), Door::Owner).await.is_err());
    }
}
