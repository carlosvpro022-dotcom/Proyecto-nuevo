mod bus;
use std::time::{Duration, Instant};
use windows::Gaming::Input::{Gamepad, GamepadButtons, RawGameController};
use windows::UI::Input::Preview::Injection::{InjectedInputGamepadInfo, InputInjector};
use windows::Win32::System::WinRT::{RO_INIT_MULTITHREADED, RoInitialize};
use windows::Win32::UI::Input::XboxController::{XINPUT_STATE, XInputGetState};
type R = Result<(), Box<dyn std::error::Error>>;
fn hora() -> u128 { std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_millis() % 1_000_000 }
fn leer(cuanto: u64) {
    let fin = Instant::now() + Duration::from_secs(cuanto);
    let mut antes = String::new();
    while Instant::now() < fin {
        let mut ve = String::new();
        for n in 0..4 {
            let mut s = XINPUT_STATE::default();
            if unsafe { XInputGetState(n, &mut s) } == 0 {
                ve += &format!("XInput{n} botones {:04x} izq {} gat {}; ", s.Gamepad.wButtons.0, s.Gamepad.sThumbLX, s.Gamepad.bRightTrigger);
            }
        }
        if let Ok(g) = Gamepad::Gamepads() {
            for g in g { if let Ok(r) = g.GetCurrentReading() { ve += &format!("WGI {:x} {:.2}; ", r.Buttons.0, r.LeftThumbstickX); } }
        }
        if let Ok(g) = RawGameController::RawGameControllers() { ve += &format!("crudos {}", g.Size().unwrap_or(0)); }
        if ve != antes { println!("{} LEE {ve}", hora()); antes = ve; }
        std::thread::sleep(Duration::from_millis(20));
    }
}
fn windows_solo() -> R {
    let i = InputInjector::TryCreate()?;
    i.InitializeGamepadInjection()?;
    println!("{} PONE con lo de Windows", hora());
    std::thread::sleep(Duration::from_secs(2));
    for v in 0..6 {
        let m = InjectedInputGamepadInfo::new()?;
        if v % 2 == 0 { m.SetButtons(GamepadButtons::A)?; m.SetLeftThumbstickX(0.5)?; m.SetRightTrigger(1.0)?; }
        println!("{} envia {:?}", hora(), i.InjectGamepadInput(&m));
        std::thread::sleep(Duration::from_millis(700));
    }
    i.UninitializeGamepadInjection()?;
    Ok(())
}
fn vigem() -> R {
    let b = bus::Bus::open()?;
    let t = Instant::now(); let mut n = 1;
    while let Err(e) = b.plug(n) { println!("hueco {n}: {e}"); n += 1; if n > 4 { return Err(e.into()); } }
    let puesto = t.elapsed(); b.ready(n)?;
    println!("PONE con ViGEm: enchufar {puesto:?}, listo {:?}", t.elapsed());
    std::thread::sleep(Duration::from_secs(2));
    for v in 0..6 {
        let g = if v % 2 == 0 { bus::Report { buttons: 0x1000, lx: 16000, rt: 255, ..Default::default() } } else { bus::Report::default() };
        let t = Instant::now(); b.send(n, g)?; println!("enviado en {:?}", t.elapsed());
        std::thread::sleep(Duration::from_millis(700));
    }
    if std::env::args().nth(2).is_none() { b.unplug(n)?; println!("desenchufado"); }
    Ok(())
}
fn mira() -> Option<(u16,i16)> { let mut s = XINPUT_STATE::default(); (unsafe { XInputGetState(0, &mut s) } == 0).then_some((s.Gamepad.wButtons.0, s.Gamepad.sThumbLX)) }
fn hasta(ms: u64, f: impl Fn() -> bool) -> Option<u128> { let t = Instant::now(); while t.elapsed() < Duration::from_millis(ms) { if f() { return Some(t.elapsed().as_millis()); } std::thread::sleep(Duration::from_millis(2)); } None }
fn repetir(veces: usize, pausa: u64) -> R {
    for v in 0..veces {
        let t = Instant::now();
        let i = InputInjector::TryCreate()?; i.InitializeGamepadInjection()?;
        let abre = t.elapsed().as_millis();
        let aparece = hasta(3000, || mira().is_some());
        let pon = |si: bool| -> windows::core::Result<()> { let m = InjectedInputGamepadInfo::new()?; if si { m.SetButtons(GamepadButtons::A)?; m.SetLeftThumbstickX(0.5)?; } i.InjectGamepadInput(&m) };
        let mut vio = vec![];
        for _ in 0..3 { pon(true)?; vio.push(hasta(400, || mira().is_some_and(|m| m.0 == 0x1000))); pon(false)?; hasta(400, || mira().is_some_and(|m| m.0 == 0)); }
        let wgi = { pon(true)?; let r = hasta(400, || Gamepad::Gamepads().is_ok_and(|g| g.into_iter().any(|g| g.GetCurrentReading().is_ok_and(|r| r.Buttons.0 == 4)))); pon(false)?; r };
        let tarde = if vio.iter().all(Option::is_none) { std::thread::sleep(Duration::from_secs(2)); pon(true)?; let r = hasta(1000, || mira().is_some_and(|m| m.0 == 0x1000)); Some(r) } else { None };
        i.UninitializeGamepadInjection()?;
        println!("VEZ {v}: abre {abre} aparece {aparece:?} vio {vio:?} wgi {wgi:?} tarde {tarde:?} se va {:?}", hasta(3000, || mira().is_none()));
        std::thread::sleep(Duration::from_millis(pausa));
    }
    Ok(())
}
fn bus_repetir(veces: usize, pausa: u64) -> R {
    for v in 0..veces {
        let t = Instant::now(); let b = bus::Bus::open()?; b.plug(1)?; b.ready(1)?;
        let abre = t.elapsed().as_millis();
        let aparece = hasta(3000, || mira().is_some());
        let pon = |si: bool| b.send(1, if si { bus::Report { buttons: 0x1000, lx: 16000, ..Default::default() } } else { bus::Report::default() });
        let mut vio = vec![];
        for _ in 0..10 { pon(true)?; vio.push(hasta(400, || mira().is_some_and(|m| m.0 == 0x1000)).map_or(-1, |x| x as i64)); pon(false)?; hasta(400, || mira().is_some_and(|m| m == (0, 0))); }
        if v % 2 == 0 { b.unplug(1)?; } else { drop(b); }
        println!("VEZ {v}: abre {abre} aparece {aparece:?} vio {vio:?} se va {:?}", hasta(3000, || mira().is_none()));
        std::thread::sleep(Duration::from_millis(pausa));
    }
    Ok(())
}
fn main() {
    let _ = unsafe { RoInitialize(RO_INIT_MULTITHREADED) };
    std::panic::set_hook(Box::new(|i| println!("PANICO {i}"))); println!("arranca"); let que = std::env::args().nth(1).unwrap_or_default();
    let r = match que.as_str() { "leer" => { leer(14); Ok(()) } "windows" => windows_solo(), "bus" => bus_repetir(std::env::args().nth(2).unwrap().parse().unwrap(), std::env::args().nth(3).unwrap().parse().unwrap()), "repetir" => repetir(std::env::args().nth(2).unwrap().parse().unwrap(), std::env::args().nth(3).unwrap().parse().unwrap()), _ => vigem() };
    if let Err(e) = r { println!("NO {que}: {e:?}"); }
}
