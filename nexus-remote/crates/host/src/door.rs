//! Aceptar una sesion en el PC.
//!
//! Un dispositivo emparejado **sin** acceso desatendido no entra solo: llama, y
//! una persona delante del PC decide. Aqui esta el timbre: el bucle del host
//! deja la peticion, el panel la ensena y la respuesta vuelve al bucle.
//!
//! No hay ningun camino por el que quien llama pueda contestarse: la respuesta
//! solo entra por [`SessionDoor::answer`], que solo llama el panel.

use std::sync::{Arc, Mutex, MutexGuard};
use std::time::Duration;

use nexus_core::{DeviceId, PermissionSet, SessionId, Timestamp};
use tokio::sync::oneshot;

/// Cuanto se espera a que alguien conteste.
///
/// Un minuto da para acercarse al PC. Pasado ese tiempo la respuesta es que no:
/// una puerta que se abre sola por no contestar no seria una puerta.
pub const ANSWER_TIMEOUT: Duration = Duration::from_secs(60);

/// Quien esta llamando, tal como se le ensena a la persona.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Caller {
    /// Sesion que pide. Es lo que se devuelve al contestar.
    pub session_id: SessionId,
    /// Dispositivo que llama.
    pub device_id: DeviceId,
    /// Nombre con el que se emparejo, no el que declare ahora.
    pub name: String,
    /// Permisos que tendria la sesion.
    pub permissions: PermissionSet,
    /// Cuando deja de esperarse respuesta.
    pub expires_at: Timestamp,
}

#[derive(Debug)]
struct Waiting {
    caller: Caller,
    answer: oneshot::Sender<bool>,
}

/// El timbre, compartido entre el bucle del host y el panel.
///
/// Solo cabe una llamada porque el host solo atiende una sesion.
#[derive(Debug, Clone, Default)]
pub struct SessionDoor(Arc<Mutex<Option<Waiting>>>);

impl SessionDoor {
    /// Una puerta sin nadie llamando.
    #[must_use]
    pub fn new() -> Self {
        Self::default()
    }

    /// Deja una llamada. La respuesta llega por el canal que devuelve.
    ///
    /// Soltar ese canal retira la llamada de la pantalla.
    #[must_use]
    pub fn ring(&self, caller: Caller) -> oneshot::Receiver<bool> {
        let (answer, ticket) = oneshot::channel();
        *self.lock() = Some(Waiting { caller, answer });
        ticket
    }

    /// Quien esta llamando ahora, si alguien sigue esperando respuesta.
    #[must_use]
    pub fn caller(&self, now: Timestamp) -> Option<Caller> {
        self.lock()
            .as_ref()
            .filter(|w| !w.answer.is_closed() && now.0 < w.caller.expires_at.0)
            .map(|w| w.caller.clone())
    }

    /// La persona contesta a **esa** llamada.
    ///
    /// Devuelve `false` si ya no espera nadie, o si quien espera es otro.
    pub fn answer(&self, session_id: SessionId, accept: bool, now: Timestamp) -> bool {
        let Some(waiting) = self
            .lock()
            .take_if(|w| w.caller.session_id == session_id && now.0 < w.caller.expires_at.0)
        else {
            return false;
        };
        waiting.answer.send(accept).is_ok()
    }

    fn lock(&self) -> MutexGuard<'_, Option<Waiting>> {
        self.0
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const NOW: Timestamp = Timestamp(1_730_000_000_000);

    fn caller() -> Caller {
        Caller {
            session_id: SessionId::new(),
            device_id: DeviceId::new(),
            name: "iPhone".to_owned(),
            permissions: PermissionSet::standard(),
            expires_at: NOW.saturating_add(ANSWER_TIMEOUT),
        }
    }

    #[test]
    fn nobody_enters_until_someone_answers() {
        let door = SessionDoor::new();
        let quien = caller();
        let mut ticket = door.ring(quien.clone());
        assert_eq!(door.caller(NOW), Some(quien.clone()));
        assert!(ticket.try_recv().is_err());

        assert!(door.answer(quien.session_id, true, NOW));
        assert_eq!(ticket.try_recv(), Ok(true));
        assert!(door.caller(NOW).is_none());
        assert!(!door.answer(quien.session_id, true, NOW), "ya se contesto");
    }

    #[test]
    fn the_answer_is_for_one_call_only() {
        // Si entre mirar y pulsar llama otro, no se le abre a el.
        let door = SessionDoor::new();
        let antes = caller();
        let _viejo = door.ring(antes.clone());
        let mut nuevo = door.ring(caller());
        assert!(!door.answer(antes.session_id, true, NOW));
        assert!(nuevo.try_recv().is_err());
    }

    #[test]
    fn a_late_answer_opens_nothing() {
        let door = SessionDoor::new();
        let quien = caller();
        let mut ticket = door.ring(quien.clone());
        let tarde = quien.expires_at;
        assert!(door.caller(tarde).is_none());
        assert!(!door.answer(quien.session_id, true, tarde));
        assert!(ticket.try_recv().is_err());
    }

    #[test]
    fn a_caller_that_leaves_disappears() {
        let door = SessionDoor::new();
        let quien = caller();
        drop(door.ring(quien.clone()));
        assert!(door.caller(NOW).is_none());
        assert!(!door.answer(quien.session_id, true, NOW));
    }
}
