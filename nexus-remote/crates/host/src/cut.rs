//! El corte de la sesion en curso, pedido por una persona en este equipo.
//!
//! Es distinto de dejar de atender: el equipo sigue disponible y el dispositivo
//! sigue autorizado, asi que puede volver a pedir sesion.

use nexus_core::SessionId;
use tokio::sync::watch;

/// Con lo que el panel corta la sesion que se esta atendiendo.
///
/// Se corta **una sesion concreta**, la que la persona estaba viendo. Si entre
/// mirar y pulsar hubiera acabado y empezado otra, esa otra no se toca.
#[derive(Debug, Clone)]
pub struct SessionCut(watch::Sender<Option<SessionId>>);

impl SessionCut {
    /// Un corte que nadie ha pedido.
    #[must_use]
    pub fn new() -> Self {
        Self(watch::Sender::new(None))
    }

    /// Pide cortar esta sesion. Si ya no existe, no pasa nada.
    pub fn cut(&self, session_id: SessionId) {
        self.0.send_replace(Some(session_id));
    }

    /// Termina cuando alguien pide cortar esta sesion.
    pub(crate) async fn requested(&self, session_id: SessionId) {
        // `self` conserva un emisor, asi que esto no puede fallar por cierre.
        let _ = self
            .0
            .subscribe()
            .wait_for(|pedida| *pedida == Some(session_id))
            .await;
    }
}

impl Default for SessionCut {
    fn default() -> Self {
        Self::new()
    }
}
