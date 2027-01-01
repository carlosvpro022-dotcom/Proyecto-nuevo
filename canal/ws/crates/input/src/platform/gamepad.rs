//! El mando de juego que crea el propio Windows 11 (ADR-0028).
//!
//! Los juegos lo ven como uno de Xbox, sin instalar ningun controlador. No esta en
//! Windows Server, y alli conectarlo da error.

use nexus_core::protocol::input::GamepadState;
use windows::Gaming::Input::GamepadButtons;
use windows::UI::Input::Preview::Injection::{InjectedInputGamepadInfo, InputInjector};

use crate::error::{InputError, InputResult};
use crate::gamepad::GamepadDevice;

/// Que boton de Windows es cada uno de los nuestros.
const BUTTONS: [(u16, GamepadButtons); 14] = [
    (GamepadState::UP, GamepadButtons::DPadUp),
    (GamepadState::DOWN, GamepadButtons::DPadDown),
    (GamepadState::LEFT, GamepadButtons::DPadLeft),
    (GamepadState::RIGHT, GamepadButtons::DPadRight),
    (GamepadState::MENU, GamepadButtons::Menu),
    (GamepadState::VIEW, GamepadButtons::View),
    (GamepadState::LEFT_STICK, GamepadButtons::LeftThumbstick),
    (GamepadState::RIGHT_STICK, GamepadButtons::RightThumbstick),
    (GamepadState::LEFT_SHOULDER, GamepadButtons::LeftShoulder),
    (GamepadState::RIGHT_SHOULDER, GamepadButtons::RightShoulder),
    (GamepadState::A, GamepadButtons::A),
    (GamepadState::B, GamepadButtons::B),
    (GamepadState::X, GamepadButtons::X),
    (GamepadState::Y, GamepadButtons::Y),
];

/// Un mando conectado a este Windows.
pub struct WindowsGamepad(InputInjector);

impl WindowsGamepad {
    /// Lo conecta.
    pub fn connect() -> InputResult<Self> {
        let injector = InputInjector::TryCreate().map_err(rejected)?;
        injector.InitializeGamepadInjection().map_err(rejected)?;
        Ok(Self(injector))
    }
}

impl GamepadDevice for WindowsGamepad {
    fn show(&mut self, state: &GamepadState) -> InputResult<()> {
        put(&self.0, state).map_err(rejected)
    }
}

impl Drop for WindowsGamepad {
    fn drop(&mut self) {
        // Si falla no hay nada mas que hacer: Windows lo quita al acabar el programa.
        let _ = self.0.UninitializeGamepadInjection();
    }
}

fn put(injector: &InputInjector, state: &GamepadState) -> windows::core::Result<()> {
    let info = InjectedInputGamepadInfo::new()?;
    let pressed = BUTTONS
        .iter()
        .filter(|(ours, _)| state.buttons & ours != 0)
        .fold(GamepadButtons::None, |all, (_, theirs)| all | *theirs);
    info.SetButtons(pressed)?;
    info.SetLeftTrigger(f64::from(state.left_trigger) / f64::from(u8::MAX))?;
    info.SetRightTrigger(f64::from(state.right_trigger) / f64::from(u8::MAX))?;
    // El recorrido negativo tiene un paso mas: se recorta para no pasarse de -1.
    let stick = |at: i16| (f64::from(at) / f64::from(i16::MAX)).max(-1.0);
    info.SetLeftThumbstickX(stick(state.left_x))?;
    info.SetLeftThumbstickY(stick(state.left_y))?;
    info.SetRightThumbstickX(stick(state.right_x))?;
    info.SetRightThumbstickY(stick(state.right_y))?;
    injector.InjectGamepadInput(&info)
}

#[allow(clippy::needless_pass_by_value)]
fn rejected(error: windows::core::Error) -> InputError {
    InputError::SystemRejected(error.to_string())
}

#[cfg(test)]
mod tests {
    #![allow(unsafe_code)]

    use super::*;
    use crate::gamepad::HeldGamepad;
    use std::time::{Duration, Instant};
    use windows::Win32::UI::Input::XboxController::{XINPUT_GAMEPAD, XINPUT_STATE, XInputGetState};

    /// Lo que ve un juego en el primer mando, si hay alguno.
    fn seen() -> Option<XINPUT_GAMEPAD> {
        let mut state = XINPUT_STATE::default();
        // SEGURIDAD: solo escribe en `state`, que vive durante la llamada.
        (unsafe { XInputGetState(0, &raw mut state) } == 0).then_some(state.Gamepad)
    }

    /// Espera a que se cumpla y dice cuanto tardo.
    fn wait(what: &str, met: impl Fn() -> bool) -> Duration {
        let start = Instant::now();
        while !met() {
            assert!(start.elapsed() < Duration::from_secs(5), "{what}");
            std::thread::sleep(Duration::from_millis(1));
        }
        start.elapsed()
    }

    /// Crea un mando de verdad y lo mira con la misma funcion que usan los juegos.
    ///
    /// Aparte porque necesita un Windows 11 sin ningun mando conectado. En Windows
    /// Server no se puede: ver el trabajo «El mando en Windows 11» de la integracion.
    #[test]
    #[ignore = "necesita Windows 11 y ningun otro mando"]
    fn los_juegos_ven_el_mando_tal_como_se_pone() {
        assert!(seen().is_none(), "ya hay un mando conectado");
        let start = Instant::now();
        let held = HeldGamepad::open(WindowsGamepad::connect).expect("Windows lo crea");
        println!("conectar: {:?}", start.elapsed());
        println!("lo ven a los {:?}", wait("aparece", || seen().is_some()));

        // Nuestros botones van en el mismo orden que los que leen los juegos.
        for (button, _) in BUTTONS {
            let state = GamepadState {
                buttons: button,
                ..GamepadState::default()
            };
            held.show(state).expect("se pone");
            wait(&format!("boton {button:#x}"), || {
                seen().is_some_and(|pad| pad.wButtons.0 == button)
            });
        }
        let state = GamepadState {
            buttons: 0,
            left_trigger: 255,
            right_trigger: 128,
            left_x: i16::MAX,
            left_y: i16::MIN,
            right_x: -16_384,
            right_y: 16_384,
        };
        held.show(state).expect("se pone");
        let near = |a: i16, b: i16| i32::from(a).abs_diff(i32::from(b)) <= 2;
        let took = wait("gatillos y palancas", || {
            seen().is_some_and(|pad| {
                pad.bLeftTrigger == 255
                    && pad.bRightTrigger.abs_diff(128) <= 1
                    && near(pad.sThumbLX, state.left_x)
                    && near(pad.sThumbLY, state.left_y)
                    && near(pad.sThumbRX, state.right_x)
                    && near(pad.sThumbRY, state.right_y)
            })
        });
        println!("un cambio se ve a los {took:?}");

        let took = wait("se suelta solo", || {
            seen().is_some_and(|pad| pad.bLeftTrigger == 0 && near(pad.sThumbLX, 0))
        });
        println!("sin noticias se suelta a los {took:?}");
        drop(held);
        wait("desaparece", || seen().is_none());
    }
}
