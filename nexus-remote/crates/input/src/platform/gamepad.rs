//! El mando de juego en Windows, con el controlador `ViGEmBus` (ADR-0028).
//!
//! Windows no deja a un programa normal hacerse pasar por un mando: hace falta un
//! controlador. `ViGEmBus` crea uno de Xbox 360, que es el que entienden casi todos los
//! juegos. Lo instala la persona; si no esta, conectar el mando da error.
//!
//! Se le habla con las ordenes que define su propio codigo (`ViGEm/km/BusShared.h`).

// Las llamadas a la API de Windows son intrinsecamente inseguras para Rust.
// Cada bloque `unsafe` de este archivo lleva su justificacion.
#![allow(unsafe_code)]

use std::fs::{File, OpenOptions};
use std::os::windows::fs::OpenOptionsExt;
use std::os::windows::io::{AsRawHandle, FromRawHandle, OwnedHandle};

use nexus_core::protocol::input::GamepadState;
use windows::Win32::Devices::DeviceAndDriverInstallation::{
    CM_GET_DEVICE_INTERFACE_LIST_PRESENT, CM_Get_Device_Interface_List_SizeW,
    CM_Get_Device_Interface_ListW, CR_SUCCESS,
};
use windows::Win32::Foundation::{ERROR_IO_PENDING, HANDLE};
use windows::Win32::Storage::FileSystem::FILE_FLAG_OVERLAPPED;
use windows::Win32::System::IO::{DeviceIoControl, GetOverlappedResult, OVERLAPPED};
use windows::Win32::System::Threading::CreateEventW;
use windows::core::GUID;

use crate::error::{InputError, InputResult};
use crate::gamepad::GamepadDevice;

/// Como se anuncia el controlador.
static BUS: GUID = GUID::from_u128(0x96E4_2B22_F5E9_42F8_B043_ED0F_932F_014F);

// Las ordenes del controlador.
const PLUG: u32 = 0x002A_A004;
const UNPLUG: u32 = 0x002A_A008;
const CHECK_VERSION: u32 = 0x002A_A00C;
const WAIT_READY: u32 = 0x002A_A010;
const SUBMIT: u32 = 0x002A_A808;

/// La version de estas ordenes.
const VERSION: u32 = 1;
/// Cuantos sitios se prueban: otro programa puede tener ya algun mando.
const SLOTS: u32 = 16;

/// Una orden sobre un mando, o la version por la que se pregunta.
#[repr(C)]
struct Order {
    size: u32,
    serial: u32,
}

/// Que mando se conecta.
#[repr(C)]
struct Plug {
    size: u32,
    serial: u32,
    /// Cero es uno de Xbox 360.
    kind: u32,
    vendor: u16,
    product: u16,
}

/// Como esta el mando. Detras de la cabecera va lo mismo que leen los juegos.
#[repr(C)]
struct Report {
    size: u32,
    serial: u32,
    buttons: u16,
    left_trigger: u8,
    right_trigger: u8,
    left_x: i16,
    left_y: i16,
    right_x: i16,
    right_y: i16,
}

/// Un mando conectado a este Windows.
pub struct WindowsGamepad {
    bus: Bus,
    serial: u32,
}

impl WindowsGamepad {
    /// Lo conecta, y espera a que Windows lo tenga listo.
    pub fn connect() -> InputResult<Self> {
        let bus = Bus::open()?;
        let plugged = (1..=SLOTS).find_map(|serial| {
            let plug = Plug {
                size: size::<Plug>(),
                serial,
                kind: 0,
                vendor: 0x045E,
                product: 0x028E,
            };
            bus.send(PLUG, &plug).ok().map(|()| serial)
        });
        let serial = plugged.ok_or_else(|| rejected("el controlador no admite otro mando"))?;
        let pad = Self { bus, serial };
        pad.bus.send(WAIT_READY, &pad.order())?;
        // Recien conectado, las palancas no estan del todo en el centro.
        pad.put(&GamepadState::default())?;
        Ok(pad)
    }

    fn put(&self, state: &GamepadState) -> InputResult<()> {
        // Los botones van en los mismos bits que los nuestros.
        let report = Report {
            size: size::<Report>(),
            serial: self.serial,
            buttons: state.buttons,
            left_trigger: state.left_trigger,
            right_trigger: state.right_trigger,
            left_x: state.left_x,
            left_y: state.left_y,
            right_x: state.right_x,
            right_y: state.right_y,
        };
        self.bus.send(SUBMIT, &report)
    }

    const fn order(&self) -> Order {
        Order {
            size: size::<Order>(),
            serial: self.serial,
        }
    }
}

impl GamepadDevice for WindowsGamepad {
    fn show(&mut self, state: &GamepadState) -> InputResult<()> {
        self.put(state)
    }
}

impl Drop for WindowsGamepad {
    fn drop(&mut self) {
        // Si falla no importa: el controlador lo quita al cerrarse el programa.
        let _ = self.bus.send(UNPLUG, &self.order());
    }
}

/// El controlador, abierto. Al cerrarlo se desconecta lo que se conecto con el.
struct Bus {
    device: File,
    /// Por donde avisa de que acabo cada orden.
    done: OwnedHandle,
}

impl Bus {
    fn open() -> InputResult<Self> {
        let path = bus_path().ok_or_else(|| rejected("no esta instalado ViGEmBus"))?;
        let device = OpenOptions::new()
            .read(true)
            .write(true)
            .custom_flags(FILE_FLAG_OVERLAPPED.0)
            .open(path)
            .map_err(rejected)?;
        // SEGURIDAD: no recibe punteros, y el identificador que devuelve es nuevo y no lo
        // tiene nadie mas.
        let done = unsafe {
            let event = CreateEventW(None, true, false, None).map_err(rejected)?;
            OwnedHandle::from_raw_handle(event.0)
        };
        let bus = Self { device, done };
        let version = Order {
            size: size::<Order>(),
            serial: VERSION,
        };
        bus.send(CHECK_VERSION, &version)?;
        Ok(bus)
    }

    /// Da una orden y espera a que acabe.
    fn send<T>(&self, code: u32, order: &T) -> InputResult<()> {
        let device = HANDLE(self.device.as_raw_handle());
        let mut wait = OVERLAPPED {
            hEvent: HANDLE(self.done.as_raw_handle()),
            ..OVERLAPPED::default()
        };
        let mut written = 0;
        // SEGURIDAD: `order` y `wait` viven hasta que `GetOverlappedResult` dice que la
        // orden acabo, porque se le pide esperar. Si no llego a empezar, nadie los usa.
        // Los dos identificadores son de `self` y siguen abiertos.
        unsafe {
            let started = DeviceIoControl(
                device,
                code,
                Some(std::ptr::from_ref(order).cast()),
                size::<T>(),
                None,
                0,
                None,
                Some(&raw mut wait),
            );
            match started {
                Err(error) if error.code() != ERROR_IO_PENDING.to_hresult() => Err(error),
                _ => GetOverlappedResult(device, &raw const wait, &raw mut written, true),
            }
        }
        .map_err(rejected)
    }
}

/// Donde esta el controlador, si esta instalado.
fn bus_path() -> Option<String> {
    let mut length = 0;
    // SEGURIDAD: solo escribe el tamano en `length`.
    let found = unsafe {
        CM_Get_Device_Interface_List_SizeW(
            &raw mut length,
            &raw const BUS,
            None,
            CM_GET_DEVICE_INTERFACE_LIST_PRESENT,
        )
    };
    if found != CR_SUCCESS {
        return None;
    }
    let mut paths = vec![0; usize::try_from(length).ok()?];
    // SEGURIDAD: escribe como mucho lo que mide `paths`, que se le da como porcion.
    let found = unsafe {
        CM_Get_Device_Interface_ListW(
            &raw const BUS,
            None,
            &mut paths,
            CM_GET_DEVICE_INTERFACE_LIST_PRESENT,
        )
    };
    let first = paths.split(|unit| *unit == 0).next()?;
    (found == CR_SUCCESS && !first.is_empty()).then(|| String::from_utf16_lossy(first))
}

/// Lo que ocupa una orden. Todas son de unos pocos bytes.
#[allow(clippy::cast_possible_truncation)]
const fn size<T>() -> u32 {
    size_of::<T>() as u32
}

fn rejected(why: impl std::fmt::Display) -> InputError {
    InputError::SystemRejected(why.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::gamepad::HeldGamepad;
    use crate::inject::InputInjector;
    use crate::platform::windows::WindowsInjector;
    use crate::resolve::ResolvedInput;
    use nexus_core::protocol::input::{KeyState, PointerButton};
    use std::time::{Duration, Instant};
    use windows::Win32::Foundation::HWND;
    use windows::Win32::UI::Input::XboxController::{XINPUT_GAMEPAD, XINPUT_STATE, XInputGetState};
    use windows::Win32::UI::WindowsAndMessaging::{
        CreateWindowExW, DestroyWindow, DispatchMessageW, GetForegroundWindow, MSG, PM_REMOVE,
        PeekMessageW, WS_EX_TOPMOST, WS_POPUP, WS_VISIBLE,
    };
    use windows::core::w;

    /// Una ventana en primer plano, como la de un juego.
    ///
    /// Hace falta: con el menu Inicio delante, Windows usa el mando para si y se lo quita
    /// a los demas, y si no hay nadie delante es el propio mando el que lo abre.
    struct Game(HWND);

    impl Game {
        fn open() -> Self {
            // SEGURIDAD: la clase es de Windows y los textos son constantes.
            let window = unsafe {
                CreateWindowExW(
                    WS_EX_TOPMOST,
                    w!("BUTTON"),
                    w!("Juego"),
                    WS_POPUP | WS_VISIBLE,
                    0,
                    0,
                    800,
                    600,
                    None,
                    None,
                    None,
                    None,
                )
            };
            Self(window.expect("se abre"))
        }

        /// Le da un clic, como haria quien va a jugar, hasta que este delante.
        fn bring_to_front(&self) {
            let mut mouse = WindowsInjector::new().expect("hay raton");
            let start = Instant::now();
            // SEGURIDAD: no recibe nada.
            while unsafe { GetForegroundWindow() } != self.0 {
                assert!(
                    start.elapsed() < Duration::from_secs(5),
                    "no se pone delante"
                );
                let click = |state| ResolvedInput::Button {
                    button: PointerButton::Left,
                    state,
                };
                for input in [
                    ResolvedInput::MoveCursor { x: 400, y: 300 },
                    click(KeyState::Down),
                    click(KeyState::Up),
                ] {
                    mouse.inject(&input).expect("se hace clic");
                }
                for _ in 0..50 {
                    attend();
                    std::thread::sleep(Duration::from_millis(5));
                }
            }
        }
    }

    impl Drop for Game {
        fn drop(&mut self) {
            // SEGURIDAD: la ventana es de este hilo y no se vuelve a usar.
            let _ = unsafe { DestroyWindow(self.0) };
        }
    }

    /// Atiende lo que Windows le dice a la ventana.
    fn attend() {
        let mut message = MSG::default();
        // SEGURIDAD: solo escribe en `message`, que vive durante las dos llamadas.
        unsafe {
            while PeekMessageW(&raw mut message, None, 0, 0, PM_REMOVE).as_bool() {
                DispatchMessageW(&raw const message);
            }
        }
    }

    /// Lo que ve un juego en el primer mando, si hay alguno.
    fn seen() -> Option<XINPUT_GAMEPAD> {
        seen_in(0)
    }

    /// Lo que ve un juego en uno de los cuatro mandos que admite.
    fn seen_in(slot: u32) -> Option<XINPUT_GAMEPAD> {
        let mut state = XINPUT_STATE::default();
        // SEGURIDAD: solo escribe en `state`, que vive durante la llamada.
        (unsafe { XInputGetState(slot, &raw mut state) } == 0).then_some(state.Gamepad)
    }

    /// Espera a que se cumpla y dice cuanto tardo.
    fn wait(what: &str, met: impl Fn() -> bool) -> Duration {
        let start = Instant::now();
        while !met() {
            assert!(start.elapsed() < Duration::from_secs(5), "{what}");
            attend();
            std::thread::sleep(Duration::from_millis(1));
        }
        start.elapsed()
    }

    /// Crea un mando de verdad y lo mira con la misma funcion que usan los juegos.
    ///
    /// Aparte porque necesita el controlador, que en Windows Server no funciona: ver el
    /// trabajo «El mando en Windows 11» de la integracion. Se repite porque otra manera
    /// de hacerlo solo iba bien las primeras veces.
    #[test]
    #[ignore = "necesita Windows 11 con ViGEmBus y ningun otro mando"]
    fn los_juegos_ven_el_mando_tal_como_se_pone() {
        let game = Game::open();
        for _ in 0..10 {
            game.bring_to_front();
            check_once();
        }
    }

    /// Dos a la vez, conectados como los conecta una sesion.
    #[test]
    #[ignore = "necesita Windows 11 con ViGEmBus y ningun otro mando"]
    fn los_juegos_ven_dos_mandos_y_no_los_confunden() {
        let game = Game::open();
        let mut injector = WindowsInjector::new().expect("hay escritorio");
        for _ in 0..3 {
            game.bring_to_front();
            check_two(&mut injector);
        }
    }

    fn check_two(injector: &mut WindowsInjector) {
        assert!(seen().is_none(), "ya hay un mando conectado");
        let connect = |player, connected| ResolvedInput::ConnectGamepad { player, connected };
        let hold = |player, buttons| ResolvedInput::Gamepad {
            player,
            state: GamepadState {
                buttons,
                ..GamepadState::default()
            },
        };
        let pressed = |slot| seen_in(slot).map(|pad| pad.wButtons.0);
        for player in [0, 1] {
            injector.inject(&connect(player, true)).expect("se conecta");
            wait("aparece", || seen_in(u32::from(player)).is_some());
        }
        let (a, b) = (GamepadState::A, GamepadState::B);
        for (first, second) in [(a, 0), (0, b), (b, a), (a, a), (0, 0)] {
            // Se insiste, como la pagina: si no, el que no cambia se soltaria.
            let start = Instant::now();
            while (pressed(0), pressed(1)) != (Some(first), Some(second)) {
                assert!(
                    start.elapsed() < Duration::from_secs(5),
                    "{first:#x} y {second:#x}"
                );
                injector.inject(&hold(0, first)).expect("se pone");
                injector.inject(&hold(1, second)).expect("se pone");
                attend();
                std::thread::sleep(Duration::from_millis(5));
            }
        }
        injector.inject(&connect(0, false)).expect("se quita");
        wait("se va el primero", || seen_in(0).is_none());
        injector.inject(&hold(1, b)).expect("el otro sigue");
        wait("y el otro sigue", || pressed(1) == Some(b));
        injector.inject(&connect(1, false)).expect("se quita");
        wait("se va el segundo", || seen_in(1).is_none());
    }

    fn check_once() {
        assert!(seen().is_none(), "ya hay un mando conectado");
        let start = Instant::now();
        let held = HeldGamepad::open(WindowsGamepad::connect).expect("Windows lo crea");
        println!("conectar: {:?}", start.elapsed());
        println!("lo ven a los {:?}", wait("aparece", || seen().is_some()));

        // Nuestros botones van en el mismo orden que los que leen los juegos.
        for button in (0..16).map(|n| 1 << n).filter(|n| n & 0x0C00 == 0) {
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
        let took = wait("gatillos y palancas", || {
            seen().is_some_and(|pad| {
                pad.bLeftTrigger == 255
                    && pad.bRightTrigger == 128
                    && pad.sThumbLX == state.left_x
                    && pad.sThumbLY == state.left_y
                    && pad.sThumbRX == state.right_x
                    && pad.sThumbRY == state.right_y
            })
        });
        println!("un cambio se ve a los {took:?}");

        let took = wait("se suelta solo", || {
            seen().is_some_and(|pad| pad.bLeftTrigger == 0 && pad.sThumbLX == 0)
        });
        println!("sin noticias se suelta a los {took:?}");
        drop(held);
        wait("desaparece", || seen().is_none());
    }
}
