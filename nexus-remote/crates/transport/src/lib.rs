//! # nexus-transport
//!
//! Capa de transporte: codificacion de los mensajes de senalizacion, estado del
//! enlace con el servidor y configuracion ICE.
//!
//! # Estado de implementacion
//!
//! La conexion WebRTC vive en [`peer`]: canales de datos, pista de video y las
//! huellas con las que se ata la sesion. Alrededor de ella:
//!
//! - [`codec`]: serializacion de los mensajes con limite de tamano, para que un
//!   mensaje enorme no pueda agotar la memoria del host.
//! - [`link`]: la maquina de estados del enlace de senalizacion con su politica
//!   de reconexion.
//! - [`ice`]: la configuracion de servidores STUN y TURN, con validacion y la
//!   politica de forzar relay.

#![forbid(unsafe_code)]

#[cfg(feature = "peer")]
mod bandwidth;
#[cfg(feature = "peer")]
pub mod client;
pub mod codec;
pub mod error;
#[cfg(feature = "peer")]
mod feedback;
pub mod ice;
pub mod link;
#[cfg(feature = "peer")]
mod outlet;
#[cfg(feature = "peer")]
pub mod peer;

#[cfg(feature = "peer")]
pub use client::{Accepted, ConnectRequest, SignalingClient};
pub use codec::{MAX_MESSAGE_BYTES, decode_server_message, encode_client_message};
pub use error::{TransportError, TransportResult};
pub use ice::{IceConfiguration, TransportPolicy};
pub use link::{LinkEvent, LinkState, SignalingLink};
#[cfg(feature = "peer")]
pub use peer::{LinkPhase, NetworkOptions, PeerEvent, PeerRole, PeerSession, resolve_public_ip};
