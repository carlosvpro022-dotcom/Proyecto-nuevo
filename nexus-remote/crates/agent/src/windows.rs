//! Las cinco vias sobre tuberias de Windows, una por via, y los agentes que lanza el
//! Supervisor.

use std::convert::Infallible;
use std::time::Duration;

use nexus_local_channel::names::{
    AGENT_PIPES, AgentNews, Launched, Nothing, SUPERVISOR_PIPE, SUPERVISOR_SERVICE,
};
use nexus_local_channel::{Channel, ChannelError, ChannelResult, Expected, Listener, Sid, connect};

use crate::remote::Attacher;
use crate::wire::{AgentLanes, CoreLanes, LANES, Stream};

/// Lo que tiene quien abrio una via para abrir las demas.
const REST: Duration = Duration::from_secs(10);

/// Lo que puede ocupar una noticia del Supervisor.
const NEWS_BYTES: u32 = 1024;
/// Cada cuanto se vuelve a probar una tuberia ocupada.
const BUSY_RETRY: Duration = Duration::from_millis(200);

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

/// Atiende a cada agente que anuncie el Supervisor, mientras no se deje de esperar.
///
/// Solo vuelve si falla. Si la tuberia esta ocupada, insiste. Hay que llamarlo dentro de
/// [`RemoteDesktop::runtime`](crate::RemoteDesktop::runtime).
///
/// # Errors
///
/// Si no se puede seguir atendiendo en el canal del Supervisor.
pub async fn follow_supervisor(attacher: &Attacher) -> ChannelResult<Infallible> {
    let mut listener = supervisor_listener().await;
    let supervisor = Expected::Service(SUPERVISOR_SERVICE.to_owned());
    let mut door = None;
    loop {
        let pipe = listener.accept(&supervisor).await?;
        tracing::info!("el Supervisor esta en marcha");
        let mut channel = Channel::<_, AgentNews, Nothing>::new(pipe, NEWS_BYTES);
        let mut news = channel.recv().await;
        loop {
            let AgentNews { agent } = match news {
                Ok(Some(told)) => told,
                Ok(None) => break,
                Err(error) => {
                    tracing::warn!(%error, "se corta el canal con el Supervisor");
                    break;
                }
            };
            // Con la noticia siguiente se deja de servir al agente de la anterior.
            news = match agent {
                None => channel.recv().await,
                Some(agent) => tokio::select! {
                    news = channel.recv() => news,
                    () = one_agent(attacher, &mut door, &agent) => channel.recv().await,
                },
            };
        }
        tracing::warn!("el Supervisor se fue");
    }
}

/// Abre la tuberia del Supervisor, insistiendo mientras este ocupada.
///
/// Al reiniciarse el nucleo lo esta un momento: el Supervisor aun no ha soltado la de
/// antes. Si la tuviera otro programa no le serviria de nada, porque el Supervisor
/// comprueba quien atiende; aqui solo se puede decir y seguir intentandolo.
async fn supervisor_listener() -> Listener {
    let mut told = false;
    loop {
        match Listener::open(SUPERVISOR_PIPE, &[Sid::system()]) {
            Ok(listener) => return listener,
            Err(error) => {
                if !told {
                    tracing::warn!(%error, "la tuberia del Supervisor esta ocupada; se insiste");
                }
                told = true;
                tokio::time::sleep(BUSY_RETRY).await;
            }
        }
    }
}

/// Espera a este agente y lo sirve hasta que se vaya.
///
/// La puerta se guarda de uno a otro: mientras la cuenta sea la misma, sus nombres nunca
/// quedan libres.
async fn one_agent(attacher: &Attacher, door: &mut Option<(Sid, Door)>, agent: &Launched) {
    let served = async {
        let account = Sid::parse(&agent.account)?;
        if door.as_ref().is_none_or(|(whose, _)| *whose != account) {
            *door = None;
            let open = Door::open(AGENT_PIPES, std::slice::from_ref(&account))?;
            *door = Some((account, open));
        }
        if let Some((_, door)) = door {
            let lanes = door.lanes(&Expected::Process(agent.pid)).await?;
            attacher.attach(lanes).await;
        }
        Ok::<_, ChannelError>(())
    };
    if let Err(error) = served.await {
        tracing::error!(%error, "no se puede atender al agente");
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
