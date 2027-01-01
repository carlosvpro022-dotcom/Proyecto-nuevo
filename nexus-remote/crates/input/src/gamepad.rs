//! Un mando de juego que se queda como lo dejaron, mientras se sepa de quien lo maneja.
//!
//! El sistema guarda el ultimo estado que se le dio. Si la red se corta con el gatillo
//! apretado, el coche seguiria acelerando solo: por eso, sin noticias, se suelta todo.

use std::sync::mpsc::{self, RecvTimeoutError, Sender};
use std::thread::JoinHandle;
use std::time::{Duration, Instant};

use nexus_core::protocol::input::GamepadState;

use crate::error::{InputError, InputResult};

/// Lo que se espera a saber de quien lo maneja antes de soltarlo todo.
///
/// El telefono repite el estado cada cuarto de segundo aunque no cambie.
const PATIENCE: Duration = Duration::from_secs(1);
/// Lo que se espera a que el sistema lo conecte.
const CONNECTING: Duration = Duration::from_secs(3);
/// Cada cuanto se insiste cuando el sistema rechaza un estado: suelto, puede pasar.
const RETRY: Duration = Duration::from_millis(5);
/// Lo que se insiste antes de dar el mando por perdido.
const GIVE_UP: Duration = Duration::from_millis(500);

/// Un mando que los juegos de este equipo ven conectado. Al soltarlo, se desconecta.
pub trait GamepadDevice {
    /// Lo pone asi.
    ///
    /// # Errors
    ///
    /// [`InputError::SystemRejected`] si el sistema no lo admite.
    fn show(&mut self, state: &GamepadState) -> InputResult<()>;
}

/// El mando de una sesion. Vive en su propio hilo, y al soltarlo se desconecta.
#[derive(Debug)]
pub struct HeldGamepad {
    /// Se quita para que el hilo termine.
    states: Option<Sender<GamepadState>>,
    thread: Option<JoinHandle<()>>,
}

impl HeldGamepad {
    /// Conecta el mando que da `connect`, y espera a que este.
    ///
    /// # Errors
    ///
    /// Lo que diga `connect`, o [`InputError::SystemRejected`] si no acaba a tiempo.
    pub fn open<D: GamepadDevice>(
        connect: impl FnOnce() -> InputResult<D> + Send + 'static,
    ) -> InputResult<Self> {
        Self::open_with(connect, PATIENCE)
    }

    fn open_with<D: GamepadDevice>(
        connect: impl FnOnce() -> InputResult<D> + Send + 'static,
        patience: Duration,
    ) -> InputResult<Self> {
        let (states, inbox) = mpsc::channel();
        let (ready, answer) = mpsc::channel();
        let thread = std::thread::Builder::new()
            .name("mando".to_owned())
            .spawn(move || {
                let mut device = match connect() {
                    Ok(device) => device,
                    Err(error) => {
                        let _ = ready.send(Err(error));
                        return;
                    }
                };
                // Quien se canso de esperar ya no esta: no se deja un mando sin dueno.
                if ready.send(Ok(())).is_err() {
                    return;
                }
                let neutral = GamepadState::default();
                let (mut shown, mut wanted) = (neutral, neutral);
                let mut heard = Instant::now();
                let mut failing = None;
                loop {
                    let wait = if failing.is_some() { RETRY } else { patience };
                    match inbox.recv_timeout(wait) {
                        Ok(state) => {
                            wanted = state;
                            heard = Instant::now();
                        }
                        Err(RecvTimeoutError::Timeout) => {
                            if heard.elapsed() >= patience {
                                wanted = neutral;
                            }
                        }
                        Err(RecvTimeoutError::Disconnected) => break,
                    }
                    if wanted == shown || device.show(&wanted).is_ok() {
                        shown = wanted;
                        failing = None;
                    } else if failing.get_or_insert_with(Instant::now).elapsed() >= GIVE_UP {
                        // Se acaba el hilo, y lo nota quien mande el siguiente.
                        break;
                    }
                }
            })
            .map_err(|error| InputError::SystemRejected(error.to_string()))?;
        answer.recv_timeout(CONNECTING).map_err(|_| {
            InputError::SystemRejected("el sistema no conecta el mando".to_owned())
        })??;
        Ok(Self {
            states: Some(states),
            thread: Some(thread),
        })
    }

    /// Lo pone asi, hasta el siguiente o hasta que pase [`PATIENCE`] sin ninguno.
    ///
    /// # Errors
    ///
    /// [`InputError::SystemRejected`] si el sistema dejo de admitirlo.
    pub fn show(&self, state: GamepadState) -> InputResult<()> {
        self.states
            .as_ref()
            .and_then(|states| states.send(state).ok())
            .ok_or_else(|| InputError::SystemRejected("se perdio el mando".to_owned()))
    }

    /// Si el sistema dejo de admitirlo.
    #[must_use]
    pub fn is_lost(&self) -> bool {
        self.thread.as_ref().is_none_or(JoinHandle::is_finished)
    }
}

impl Drop for HeldGamepad {
    fn drop(&mut self) {
        self.states = None;
        if let Some(thread) = self.thread.take() {
            // Para que al volver ya no este conectado.
            let _ = thread.join();
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::{Arc, Mutex};

    /// Lo que fue pasando con el mando. `None` es que se desconecto o rechazo un estado.
    type Seen = Arc<Mutex<Vec<Option<GamepadState>>>>;

    struct Fake(Seen);

    impl GamepadDevice for Fake {
        fn show(&mut self, state: &GamepadState) -> InputResult<()> {
            let mut seen = self.0.lock().expect("sin envenenar");
            if state.buttons == GamepadState::Y {
                return Err(InputError::SystemRejected("prueba".to_owned()));
            }
            // El X se rechaza la primera vez.
            if state.buttons == GamepadState::X && !seen.contains(&None) {
                seen.push(None);
                return Err(InputError::SystemRejected("prueba".to_owned()));
            }
            seen.push(Some(*state));
            Ok(())
        }
    }

    impl Drop for Fake {
        fn drop(&mut self) {
            self.0.lock().expect("sin envenenar").push(None);
        }
    }

    fn pressing(buttons: u16) -> GamepadState {
        GamepadState {
            buttons,
            ..GamepadState::default()
        }
    }

    fn open(patience: Duration) -> (HeldGamepad, Seen) {
        let seen = Seen::default();
        let fake = Fake(Arc::clone(&seen));
        let held = HeldGamepad::open_with(move || Ok(fake), patience).expect("se conecta");
        (held, seen)
    }

    fn wait(what: impl Fn() -> bool) {
        let limit = Instant::now() + Duration::from_secs(10);
        while !what() {
            assert!(Instant::now() < limit, "no llega a pasar");
            std::thread::sleep(Duration::from_millis(5));
        }
    }

    #[test]
    fn pone_cada_estado_en_orden_y_al_soltarlo_se_desconecta() {
        let (held, seen) = open(Duration::from_secs(60));
        let a = pressing(GamepadState::A);
        for state in [a, a, GamepadState::default(), a] {
            held.show(state).expect("se pone");
        }
        drop(held);
        assert_eq!(
            *seen.lock().expect("sin envenenar"),
            [Some(a), Some(GamepadState::default()), Some(a), None],
            "lo repetido no se vuelve a poner"
        );
    }

    #[test]
    fn sin_noticias_se_suelta_solo_y_sigue_conectado() {
        let (held, seen) = open(Duration::from_millis(50));
        let a = pressing(GamepadState::A);
        held.show(a).expect("se pone");
        wait(|| seen.lock().expect("sin envenenar").len() == 2);
        assert_eq!(
            *seen.lock().expect("sin envenenar"),
            [Some(a), Some(GamepadState::default())]
        );
        assert!(!held.is_lost());
        held.show(a).expect("vuelve a servir");
    }

    #[test]
    fn si_no_se_puede_conectar_se_dice_por_que() {
        let error = || InputError::SystemRejected("no hay".to_owned());
        let refused = HeldGamepad::open(move || Err::<Fake, _>(error()));
        assert_eq!(refused.expect_err("no se conecta"), error());
    }

    #[test]
    fn un_rechazo_suelto_se_reintenta_sin_perder_el_mando() {
        let (held, seen) = open(Duration::from_secs(60));
        let x = pressing(GamepadState::X);
        held.show(x).expect("se encola");
        wait(|| seen.lock().expect("sin envenenar").len() == 2);
        assert_eq!(*seen.lock().expect("sin envenenar"), [None, Some(x)]);
        assert!(!held.is_lost());
    }

    #[test]
    fn si_el_sistema_lo_pierde_se_sabe() {
        let (held, _seen) = open(Duration::from_secs(60));
        held.show(pressing(GamepadState::Y)).expect("se encola");
        wait(|| held.is_lost());
        assert!(held.show(GamepadState::default()).is_err());
    }
}
