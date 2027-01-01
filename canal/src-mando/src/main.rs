mod bus;
use std::time::{Duration, Instant};
use windows::Win32::UI::Input::XboxController::{XINPUT_STATE, XInputGetState};
fn mira() -> Option<u16> { let mut s = XINPUT_STATE::default(); (unsafe { XInputGetState(0, &mut s) } == 0).then_some(s.Gamepad.wButtons.0) }
fn hasta(paso: u64, ms: u64, f: impl Fn() -> bool) -> Option<u128> { let t = Instant::now(); loop { if f() { return Some(t.elapsed().as_micros()); } if t.elapsed() > Duration::from_millis(ms) { return None; } if paso == 0 { std::thread::yield_now() } else { std::thread::sleep(Duration::from_millis(paso)) } } }
fn duerme(us: u64) { if us >= 2000 { std::thread::sleep(Duration::from_micros(us)) } else { let t = Instant::now(); while t.elapsed() < Duration::from_micros(us) { std::hint::spin_loop(); } } }
fn r(b: u16) -> bus::Report { bus::Report { buttons: b, ..Default::default() } }
fn main() {
    for paso in [1u64, 8, 0] {
        println!("== leyendo cada {paso} ms");
        for (como, espera) in [("mismo", 0u64), ("mismo", 300_000), ("nuevo", 0), ("nuevo", 300_000)] {
            let (mut perdidos, mut listo, mut visto) = (0, 0, vec![]);
            let mut b = bus::Bus::open().expect("bus");
            for _ in 0..8 {
                if como == "nuevo" { drop(b); b = bus::Bus::open().expect("bus"); }
                b.plug(1).expect("plug"); b.ready(1).expect("ready"); b.send(1, r(0)).expect("cero");
                if hasta(paso, 3000, || mira().is_some()).is_some() { listo += 1; }
                duerme(espera);
                b.send(1, r(0x1000)).expect("A");
                if hasta(paso, 300, || mira() == Some(0x1000)).is_none() { perdidos += 1; visto.push(mira());
                    // Cambiar a otra cosa y volver.
                    b.send(1, r(0x2000)).unwrap(); let x = hasta(paso, 100, || mira() == Some(0x2000)); b.send(1, r(0x1000)).unwrap(); let y = hasta(paso, 100, || mira() == Some(0x1000)); visto.push(Some(u16::from(x.is_some()) * 10 + u16::from(y.is_some()))); }
                b.unplug(1).unwrap(); hasta(paso.max(1), 2000, || mira().is_none());
            }
            println!("RECIEN {como} {espera} us: vistos {listo}, perdidos {perdidos} de 8 {visto:x?}");
        }
        let b = bus::Bus::open().expect("bus"); b.plug(1).expect("plug"); b.ready(1).expect("ready");
        hasta(1, 3000, || mira().is_some()); duerme(500_000);
        for hueco in [0u64, 300, 1000, 4000, 16000] {
            let (mut perdidos, mut repite, mut peor) = (0, 0, 0u128);
            for _ in 0..60 {
                let _ = b.send(1, r(0)); hasta(paso, 100, || mira() == Some(0)); duerme(9000);
                let _ = b.send(1, r(0x2000)); duerme(hueco); let _ = b.send(1, r(0x1000));
                match hasta(paso, 60, || mira() == Some(0x1000)) { Some(t) => peor = peor.max(t), None => { perdidos += 1; let _ = b.send(1, r(0x1000)); if hasta(paso, 60, || mira() == Some(0x1000)).is_some() { repite += 1; } } }
            }
            println!("SEGUIDOS {hueco} us: perdidos {perdidos} de 60, repetir lo arregla {repite}, peor {peor} us");
        }
        b.unplug(1).unwrap(); hasta(1, 2000, || mira().is_none());
    }
}
