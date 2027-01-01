//! El primer arranque del nucleo como servicio: nacer, o seguir siendo el de siempre.
//!
//! La clave del equipo esta cifrada para la cuenta de la persona, y el servicio tiene otra:
//! solo el puede cifrarla para si. Por eso no se inventa una identidad —los telefonos ya
//! emparejados no lo reconocerian— sino que espera a que el instalador le diga que hacer,
//! por un canal en el que solo entra un administrador. La clave pasa de memoria a memoria
//! y no toca el disco hasta que esta cifrada.

use std::path::Path;
use std::time::Duration;

use nexus_core::DeviceId;
use nexus_keyvault::Vault;
use nexus_local_channel::{Channel, ChannelResult};
use nexus_security::DeviceIdentity;
use serde::{Deserialize, Serialize};
use tokio::io::{AsyncRead, AsyncWrite};

use crate::error::{HostError, HostResult};
use crate::identity;

const MESSAGE_BYTES: u32 = 1024;
const SECRET_BYTES: u32 = 64;
/// Lo que se espera a que el instalador diga algo.
const PATIENCE: Duration = Duration::from_secs(5);

/// Como empezar.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case", deny_unknown_fields)]
enum Begin {
    /// Como un equipo nuevo.
    New,
    /// Como este. La clave va detras, aparte del mensaje.
    Adopt { device_id: DeviceId },
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case", deny_unknown_fields)]
enum Begun {
    As(WhoAmI),
    Refused { reason: String },
}

/// Quien quedo siendo.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct WhoAmI {
    /// El identificador del equipo.
    pub device_id: DeviceId,
    /// La huella entera de su clave publica.
    pub fingerprint: String,
}

impl WhoAmI {
    /// El que corresponde a esta identidad.
    #[must_use]
    pub fn of(identity: &DeviceIdentity) -> Self {
        Self {
            device_id: identity.device_id(),
            fingerprint: identity.public_key().fingerprint(),
        }
    }
}

/// Atiende al instalador. Devuelve quien quedo siendo, o `None` si no llego a decidirse.
///
/// # Errors
///
/// Si el canal se corta. La identidad puede haber quedado hecha o no: lo dice
/// [`identity::exists`].
pub async fn serve<S>(
    stream: S,
    data_dir: &Path,
    vault: &dyn Vault,
) -> ChannelResult<Option<WhoAmI>>
where
    S: AsyncRead + AsyncWrite + Unpin,
{
    let mut channel =
        Channel::<S, Begin, Begun>::new(stream, MESSAGE_BYTES).with_data(SECRET_BYTES);
    let told = tokio::time::timeout(PATIENCE, channel.recv_with())
        .await
        .map_err(|_| std::io::Error::from(std::io::ErrorKind::TimedOut))?;
    let Some((begin, secret)) = told? else {
        return Ok(None);
    };
    let identity = match begin {
        Begin::New => identity::load_or_create_with(data_dir, vault).map(|loaded| loaded.identity),
        Begin::Adopt { device_id } => identity::adopt(data_dir, device_id, &secret, vault),
    };
    drop(secret);
    let (answer, who) = match identity {
        Ok(identity) => {
            let who = WhoAmI::of(&identity);
            (Begun::As(who.clone()), Some(who))
        }
        Err(error) => {
            let reason = error.to_string();
            (Begun::Refused { reason }, None)
        }
    };
    channel.send(&answer).await?;
    Ok(who)
}

/// Le dice al servicio que siga siendo `identity`, o que nazca si es `None`.
///
/// # Errors
///
/// [`HostError::InvalidInput`] si no quiere, no contesta o dice ser otro.
pub async fn ask<S>(stream: S, identity: Option<&DeviceIdentity>) -> HostResult<WhoAmI>
where
    S: AsyncRead + AsyncWrite + Unpin,
{
    let failed = |error: String| HostError::InvalidInput(format!("el servicio: {error}"));
    let mut channel =
        Channel::<S, Begun, Begin>::new(stream, MESSAGE_BYTES).with_data(SECRET_BYTES);
    let sent = match identity {
        None => channel.send(&Begin::New).await,
        Some(identity) => {
            let device_id = identity.device_id();
            let secret = identity.export_secret();
            channel
                .send_with(&Begin::Adopt { device_id }, secret.as_slice())
                .await
        }
    };
    sent.map_err(|e| failed(e.to_string()))?;
    let who = match channel.recv().await.map_err(|e| failed(e.to_string()))? {
        Some(Begun::As(who)) => who,
        Some(Begun::Refused { reason }) => return Err(failed(reason)),
        None => return Err(failed("se fue sin contestar".to_owned())),
    };
    if identity.is_some_and(|identity| WhoAmI::of(identity) != who) {
        return Err(failed("dice ser otro equipo".to_owned()));
    }
    Ok(who)
}

/// Espera al instalador hasta que el equipo tenga identidad en `data_dir`.
///
/// # Errors
///
/// Si el canal deja de poder abrirse.
#[cfg(windows)]
pub async fn wait(data_dir: &Path, vault: &dyn Vault) -> ChannelResult<WhoAmI> {
    use nexus_local_channel::names::FIRST_RUN_PIPE;
    use nexus_local_channel::{Listener, Sid};

    let mut listener = Listener::open_when_free(FIRST_RUN_PIPE, &[Sid::administrators()]).await;
    loop {
        let pipe = listener.accept_allowed().await?;
        match serve(pipe, data_dir, vault).await {
            Ok(Some(who)) => return Ok(who),
            Ok(None) => {}
            Err(error) => tracing::warn!(%error, "el instalador no termino de hablar"),
        }
    }
}

#[cfg(test)]
mod tests {
    use nexus_keyvault::PlainVault;

    use super::*;

    async fn meet(dir: &Path, identity: Option<&DeviceIdentity>) -> HostResult<WhoAmI> {
        let (here, there) = tokio::io::duplex(64);
        let (served, answer) = tokio::join!(serve(there, dir, &PlainVault), ask(here, identity));
        assert_eq!(served.unwrap(), answer.as_ref().ok().cloned());
        answer
    }

    #[tokio::test]
    async fn the_service_goes_on_being_the_same_computer() {
        let dir = tempfile::tempdir().unwrap();
        let identity = DeviceIdentity::generate(DeviceId::new());
        assert!(!identity::exists(dir.path()));
        let who = meet(dir.path(), Some(&identity)).await.unwrap();
        assert_eq!(who, WhoAmI::of(&identity));

        let loaded = identity::load_or_create_with(dir.path(), &PlainVault).unwrap();
        assert_eq!(loaded.identity.device_id(), identity.device_id());
        assert_eq!(loaded.identity.public_key(), identity.public_key());

        // Y nadie lo cambia despues por otro.
        let other = DeviceIdentity::generate(DeviceId::new());
        assert!(meet(dir.path(), Some(&other)).await.is_err());
        let still = identity::load_or_create_with(dir.path(), &PlainVault).unwrap();
        assert_eq!(still.identity.device_id(), identity.device_id());
    }

    #[tokio::test]
    async fn without_a_past_it_is_born() {
        let dir = tempfile::tempdir().unwrap();
        let who = meet(dir.path(), None).await.unwrap();
        let loaded = identity::load_or_create_with(dir.path(), &PlainVault).unwrap();
        assert_eq!(who, WhoAmI::of(&loaded.identity));
    }

    #[tokio::test]
    async fn a_key_of_the_wrong_size_leaves_nothing_behind() {
        let dir = tempfile::tempdir().unwrap();
        let (here, there) = tokio::io::duplex(256);
        let wrong = async {
            let mut channel =
                Channel::<_, Begun, Begin>::new(here, MESSAGE_BYTES).with_data(SECRET_BYTES);
            let device_id = DeviceId::new();
            let adopt = Begin::Adopt { device_id };
            channel.send_with(&adopt, &[7; 31]).await.unwrap();
            channel.recv().await.unwrap()
        };
        let (served, answer) = tokio::join!(serve(there, dir.path(), &PlainVault), wrong);
        assert_eq!(served.unwrap(), None);
        assert!(matches!(answer, Some(Begun::Refused { .. })));
        assert!(!identity::exists(dir.path()));
    }
}
