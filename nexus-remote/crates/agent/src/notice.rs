//! El icono de la barra de tareas: que se vea que el agente esta, y quien esta conectado.
//!
//! Es lo que la ventana de la aplicacion ya dice. El agente no tiene ventana, y nadie
//! debe poder ver un escritorio sin que se note en el.

// La API de Windows es insegura para Rust. Cada bloque lleva su motivo.
#![allow(unsafe_code)]

use std::sync::atomic::{AtomicIsize, Ordering};
use std::sync::{Mutex, PoisonError};

use windows::Win32::Foundation::{HWND, LPARAM, WPARAM};
use windows::Win32::UI::Shell::{
    NIF_ICON, NIF_INFO, NIF_TIP, NIIF_INFO, NIM_ADD, NIM_MODIFY, NOTIFYICONDATAW, Shell_NotifyIconW,
};
use windows::Win32::UI::WindowsAndMessaging::{
    CreateIconFromResourceEx, CreateWindowExW, DispatchMessageW, HICON, LR_DEFAULTCOLOR, MSG,
    MWMO_INPUTAVAILABLE, MsgWaitForMultipleObjectsEx, PM_REMOVE, PeekMessageW, PostMessageW,
    QS_ALLINPUT, WM_APP, WS_EX_TOOLWINDOW, WS_POPUP,
};
use windows::core::w;

const ICON: &[u8] = include_bytes!("../../../apps/windows-host/src-tauri/icons/32x32.png");
/// La version de icono que entiende `CreateIconFromResourceEx`.
const ICON_VERSION: u32 = 0x0003_0000;
/// Cada cuanto se comprueba que el icono sigue: si el Explorador se reinicia, se pierde.
const CHECK_MS: u32 = 3_000;

static WHO: Mutex<Option<String>> = Mutex::new(None);
static WINDOW: AtomicIsize = AtomicIsize::new(0);

/// Pone el icono. Dura lo que dure el programa.
pub fn start() {
    let thread = std::thread::Builder::new()
        .name("nexus-aviso".to_owned())
        .spawn(run);
    if let Err(error) = thread {
        tracing::error!(%error, "no se puede ensenar quien esta conectado");
    }
}

/// Cambia lo que dice, y avisa si alguien acaba de conectarse.
pub fn announce(who: Option<&str>) {
    *WHO.lock().unwrap_or_else(PoisonError::into_inner) = who.map(str::to_owned);
    let window = HWND(WINDOW.load(Ordering::Acquire) as *mut _);
    if !window.is_invalid() {
        // SAFETY: solo despierta al hilo del icono; si la ventana no existe, falla y ya.
        let _ = unsafe { PostMessageW(Some(window), WM_APP, WPARAM(0), LPARAM(0)) };
    }
}

fn run() {
    // SAFETY: una ventana corriente de una clase del sistema, que nunca se ensena. Solo
    // la usa este hilo. El icono se copia de unos bytes que viven siempre.
    let made = unsafe {
        CreateWindowExW(
            WS_EX_TOOLWINDOW,
            w!("STATIC"),
            w!("NEXUS REMOTE"),
            WS_POPUP,
            0,
            0,
            0,
            0,
            None,
            None,
            None,
            None,
        )
        .and_then(|window| {
            CreateIconFromResourceEx(ICON, true, ICON_VERSION, 0, 0, LR_DEFAULTCOLOR)
                .map(|icon| (window, icon))
        })
    };
    let (window, icon) = match made {
        Ok(made) => made,
        Err(error) => {
            tracing::error!(%error, "no se puede ensenar quien esta conectado");
            return;
        }
    };
    WINDOW.store(window.0 as isize, Ordering::Release);

    let mut shown = None;
    let mut present = false;
    loop {
        let who = WHO.lock().unwrap_or_else(PoisonError::into_inner).clone();
        // El globo solo al conectarse alguien, no cada vez que se repasa el icono.
        let news = who.is_some() && who != shown;
        let data = describe(window, icon, who.as_deref(), news);
        // SAFETY: `data` vive durante las dos llamadas y dice su tamano.
        let ok = unsafe {
            Shell_NotifyIconW(NIM_MODIFY, &raw const data).as_bool()
                || Shell_NotifyIconW(NIM_ADD, &raw const data).as_bool()
        };
        if ok != present {
            present = ok;
            tracing::info!(a_la_vista = ok, "icono de la barra de tareas");
        }
        if ok {
            shown = who;
        }
        wait();
    }
}

/// Espera a que haya algo que hacer, y atiende lo que Windows mande a la ventana.
fn wait() {
    let mut message = MSG::default();
    // SAFETY: `message` es de este hilo y vale para cada llamada.
    unsafe {
        MsgWaitForMultipleObjectsEx(None, CHECK_MS, QS_ALLINPUT, MWMO_INPUTAVAILABLE);
        while PeekMessageW(&raw mut message, None, 0, 0, PM_REMOVE).as_bool() {
            DispatchMessageW(&raw const message);
        }
    }
}

fn describe(window: HWND, icon: HICON, who: Option<&str>, news: bool) -> NOTIFYICONDATAW {
    let mut data = NOTIFYICONDATAW {
        cbSize: size_of::<NOTIFYICONDATAW>() as u32,
        hWnd: window,
        uID: 1,
        uFlags: NIF_ICON | NIF_TIP,
        hIcon: icon,
        ..Default::default()
    };
    let text = who.map_or_else(
        || "NEXUS REMOTE: nadie conectado".to_owned(),
        |who| format!("NEXUS REMOTE: {who} está viendo este equipo"),
    );
    copy(&text, &mut data.szTip);
    if let Some(who) = who.filter(|_| news) {
        data.uFlags |= NIF_INFO;
        data.dwInfoFlags = NIIF_INFO;
        copy("NEXUS REMOTE", &mut data.szInfoTitle);
        copy(
            &format!("{who} se ha conectado a este equipo"),
            &mut data.szInfo,
        );
    }
    data
}

/// Copia lo que quepa, acabado en cero y sin partir una letra por la mitad.
fn copy(text: &str, into: &mut [u16]) {
    let mut at = 0;
    for letter in text.chars() {
        let end = at + letter.len_utf16();
        if end >= into.len() {
            break;
        }
        letter.encode_utf16(&mut into[at..end]);
        at = end;
    }
    into[at] = 0;
}

#[cfg(test)]
mod tests {
    use super::copy;

    #[test]
    fn a_long_name_is_cut_between_letters_and_ends_in_zero() {
        let mut room = [7_u16; 6];
        copy("ab😀😀😀", &mut room);
        assert_eq!(String::from_utf16(&room[..4]).unwrap(), "ab😀");
        assert_eq!(room[4], 0);
        copy("", &mut room);
        assert_eq!(room[0], 0);
    }
}
