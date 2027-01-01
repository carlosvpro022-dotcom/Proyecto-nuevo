//! Las cinco vias sobre tuberias de Windows, una por via.

use std::time::Duration;

use nexus_local_channel::{ChannelError, ChannelResult, Expected, Listener, Sid, connect};

use crate::wire::{AgentLanes, CoreLanes, LANES, Stream};

/// Con lo que empieza el nombre de las cinco tuberias.
pub const AGENT: &str = "NexusRemote.agente";

/// Lo que tiene quien abrio una via para abrir las demas.
const REST: Duration = Duration::from_secs(10);

fn lane_name(prefix: &str, lane: &str) -> String {
    format!("{prefix}.{lane}")
}

/// Por donde entran los agentes, del lado del nucleo.
#[derive(Debug)]
pub struct Door(Vec<Listener>);

impl Door {
    /// Crea las cinco tuberias para las cuentas de `allowed`, y nadie mas.
    ///
    /// Hay que llamarlo dentro de
    /// [`RemoteDesktop::runtime`](crate::RemoteDesktop::runtime).
    ///
    /// # Errors
    ///
    /// Los de [`Listener::open`]: sobre todo, que haya otro programa en su lugar.
    pub fn open(prefix: &str, allowed: &[Sid]) -> ChannelResult<Self> {
        LANES
            .iter()
            .map(|lane| Listener::open(&lane_name(prefix, lane), allowed))
            .collect::<ChannelResult<_>>()
            .map(Self)
    }

    /// Espera a que `expected` abra sus cinco vias.
    ///
    /// # Errors
    ///
    /// Los de [`Listener::accept`].
    pub async fn lanes(&mut self, expected: &Expected) -> ChannelResult<CoreLanes> {
        loop {
            let mut streams: Vec<Stream> = Vec::with_capacity(LANES.len());
            for listener in &mut self.0 {
                let accept = listener.accept(expected);
                let pipe = if streams.is_empty() {
                    accept.await?
                } else if let Ok(pipe) = tokio::time::timeout(REST, accept).await {
                    pipe?
                } else {
                    break;
                };
                streams.push(Box::new(pipe));
            }
            match <[Stream; LANES.len()]>::try_from(streams) {
                Ok(streams) => return Ok(CoreLanes::new(streams)),
                Err(some) => tracing::warn!(abiertas = some.len(), "el agente entro a medias"),
            }
        }
    }
}

/// Abre las cinco vias, del lado del agente.
///
/// # Errors
///
/// Los de [`connect`]: que no haya nadie en `patience`, o que sea otro.
pub async fn enter(
    prefix: &str,
    expected: &Expected,
    patience: Duration,
) -> ChannelResult<AgentLanes> {
    // En el orden en que las espera el nucleo.
    let mut streams: Vec<Stream> = Vec::with_capacity(LANES.len());
    for lane in LANES {
        let pipe = connect(&lane_name(prefix, lane), expected, patience).await?;
        streams.push(Box::new(pipe));
    }
    <[Stream; LANES.len()]>::try_from(streams)
        .map(AgentLanes::new)
        .map_err(|_| ChannelError::Broken)
}
