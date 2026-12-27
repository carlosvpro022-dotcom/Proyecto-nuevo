//! Emparejamiento de un dispositivo nuevo.
//!
//! Lo que autoriza a un dispositivo no es un secreto que viaje por la red: es
//! una persona delante del PC que compara la huella de la clave en las dos
//! pantallas y dice que si. Aqui esta la parte sin red de eso:
//!
//! - [`PairingWindow`]: el rato durante el que el PC admite peticiones. La abre
//!   una persona, con los permisos ya elegidos, y se cierra sola.
//! - [`PairingInvite`]: lo que el PC ensena en su QR, que es un enlace a la
//!   pagina del servidor propio.
//!
//! # Que protege cada cosa
//!
//! El **identificador de la ventana** es aleatorio (122 bits) y solo esta en el
//! enlace: quien no lo tenga no consigue ni que el PC pregunte. Pero el servidor
//! lo ve pasar, asi que no autoriza nada por si mismo.
//!
//! La **huella** es lo que cierra el paso a un servidor manipulado: si cambiase
//! la clave del dispositivo por la suya, el PC ensenaria una huella distinta de
//! la que muestra el dispositivo.
//!
//! La **clave publica del PC** va en el enlace y no en ningun mensaje: asi el
//! dispositivo sabe con quien habla sin preguntarselo al servidor.

use std::fmt::Write as _;
use std::time::Duration;

use nexus_core::{DeviceId, PairingId, PermissionSet, Timestamp};

use crate::identity::DevicePublicKey;

/// Tiempo que permanece abierta la ventana.
///
/// Cinco minutos alcanzan para coger el telefono y comparar la huella.
pub const DEFAULT_PAIRING_TTL: Duration = Duration::from_secs(300);

/// Rato durante el que el PC admite que un dispositivo nuevo pida permiso.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PairingWindow {
    /// Identificador. Solo lo conoce quien tenga el enlace.
    pub id: PairingId,
    /// Host que la abrio.
    pub host_id: DeviceId,
    /// Cuando se cierra sola.
    pub expires_at: Timestamp,
    /// Permisos que recibira el dispositivo.
    pub permissions: PermissionSet,
    /// Si podra conectarse sin que nadie acepte en el PC.
    pub unattended_access: bool,
}

impl PairingWindow {
    /// Abre una ventana.
    #[must_use]
    pub fn open(
        host_id: DeviceId,
        permissions: PermissionSet,
        unattended_access: bool,
        ttl: Duration,
        now: Timestamp,
    ) -> Self {
        Self {
            id: PairingId::new(),
            host_id,
            expires_at: now.saturating_add(ttl),
            permissions,
            unattended_access,
        }
    }

    /// Si todavia admite peticiones.
    #[must_use]
    pub const fn is_open_at(&self, now: Timestamp) -> bool {
        now.0 < self.expires_at.0
    }

    /// Lo que le queda abierta.
    #[must_use]
    pub const fn remaining(&self, now: Timestamp) -> Duration {
        Duration::from_millis(self.expires_at.0.saturating_sub(now.0))
    }
}

/// Lo que hace falta para que un dispositivo pida permiso a este PC.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PairingInvite {
    /// URL del servidor de senalizacion propio.
    pub signaling_url: String,
    /// Host al que pedirselo.
    pub host_id: DeviceId,
    /// Ventana abierta.
    pub pairing_id: PairingId,
    /// Clave publica del host.
    pub host_public_key: DevicePublicKey,
}

impl PairingInvite {
    /// El enlace que va en el QR.
    ///
    /// Apunta a la raiz del servidor propio, que es quien sirve la pagina. Los
    /// datos van detras de `#` porque esa parte de una direccion no se envia al
    /// servidor al abrirla.
    ///
    /// `None` si la URL de senalizacion no es de un WebSocket.
    #[must_use]
    pub fn link(&self) -> Option<String> {
        let (scheme, rest) = if let Some(rest) = self.signaling_url.strip_prefix("wss://") {
            ("https", rest)
        } else {
            ("http", self.signaling_url.strip_prefix("ws://")?)
        };
        let authority = rest.split(['/', '?', '#']).next().unwrap_or_default();
        if authority.is_empty() {
            return None;
        }
        Some(format!(
            "{scheme}://{authority}/#servidor={}&host={}&clave={}&emparejar={}",
            percent_encode(&self.signaling_url),
            self.host_id,
            self.host_public_key.to_hex(),
            self.pairing_id,
        ))
    }
}

/// Codifica un valor para ponerlo en los parametros de un enlace.
fn percent_encode(value: &str) -> String {
    let mut out = String::with_capacity(value.len());
    for byte in value.bytes() {
        if byte.is_ascii_alphanumeric() || b"-._~".contains(&byte) {
            out.push(char::from(byte));
        } else {
            let _ = write!(out, "%{byte:02X}");
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::identity::DeviceIdentity;

    const NOW: Timestamp = Timestamp(1_730_000_000_000);

    fn window() -> PairingWindow {
        PairingWindow::open(
            DeviceId::new(),
            PermissionSet::standard(),
            false,
            DEFAULT_PAIRING_TTL,
            NOW,
        )
    }

    #[test]
    fn a_window_closes_by_itself() {
        let window = window();
        let end = Timestamp(NOW.0 + DEFAULT_PAIRING_TTL.as_millis() as u64);
        assert!(window.is_open_at(NOW));
        assert!(window.is_open_at(Timestamp(end.0 - 1)));
        assert!(!window.is_open_at(end), "en el limite ya esta cerrada");
        assert_eq!(window.remaining(NOW), DEFAULT_PAIRING_TTL);
        assert_eq!(window.remaining(Timestamp(end.0 + 5)), Duration::ZERO);
    }

    #[test]
    fn two_windows_never_share_identifier() {
        assert_ne!(window().id, window().id);
    }

    fn invite(url: &str) -> PairingInvite {
        let host_id = DeviceId::new();
        PairingInvite {
            signaling_url: url.to_owned(),
            host_id,
            pairing_id: PairingId::new(),
            host_public_key: DeviceIdentity::generate(host_id).public_key(),
        }
    }

    #[test]
    fn the_link_opens_the_page_of_the_same_server() {
        let invite = invite("wss://nexus.example:8443/v1/signaling");
        let link = invite.link().expect("hay enlace");
        assert!(
            link.starts_with(
                "https://nexus.example:8443/#servidor=wss%3A%2F%2Fnexus.example%3A8443%2Fv1%2Fsignaling&"
            ),
            "{link}"
        );
        for esperado in [
            format!("host={}", invite.host_id),
            format!("clave={}", invite.host_public_key.to_hex()),
            format!("emparejar={}", invite.pairing_id),
        ] {
            assert!(link.contains(&esperado), "falta {esperado} en {link}");
        }
    }

    #[test]
    fn nothing_sensitive_goes_before_the_fragment() {
        // Lo que va antes de `#` llega al servidor y a sus registros.
        let invite = invite("wss://nexus.example/v1/signaling");
        let link = invite.link().expect("hay enlace");
        let (visible, _) = link.split_once('#').expect("lleva fragmento");
        assert_eq!(visible, "https://nexus.example/");
    }

    #[test]
    fn a_url_that_is_not_a_websocket_gives_no_link() {
        assert!(invite("https://nexus.example").link().is_none());
        assert!(invite("wss:///v1").link().is_none());
    }
}
