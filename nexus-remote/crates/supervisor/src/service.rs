//! El servicio: que haya siempre un agente, y solo uno, en la pantalla del PC.

use std::path::PathBuf;
use std::process::ExitCode;
use std::time::{Duration, Instant};

use nexus_local_channel::names::{
    AgentNews, CORE_SERVICE, Launched, Nothing, SUPERVISOR_PIPE, SUPERVISOR_SERVICE,
};
use nexus_local_channel::{Channel, ChannelResult, Expected, Sid, connect};
use nexus_service::Events;
use tokio::net::windows::named_pipe::NamedPipeClient;

use crate::agent::Agent;

/// Lo que puede ocupar un mensaje.
const MESSAGE_BYTES: u32 = 1024;
/// Lo que se espera al nucleo antes de volver a mirar si hay que parar.
const PATIENCE: Duration = Duration::from_secs(5);
/// Cada cuanto se mira si el agente sigue y si la pantalla es de la misma sesion.
const CHECK: Duration = Duration::from_secs(1);
/// Lo que se le da a un agente para que termine por las buenas.
const FAREWELL: Duration = Duration::from_secs(4);
/// Lo que se espera a lanzar otro cuando uno se cae enseguida, como mucho.
const SLOWEST: Duration = Duration::from_secs(30);
/// Lo que tiene que durar uno para que el siguiente salga sin esperar.
const HEALTHY: Duration = Duration::from_secs(60);

type Core = Channel<NamedPipeClient, Nothing, AgentNews>;

pub fn main() -> ExitCode {
    if let Some(data) = std::env::var_os("ProgramData") {
        let folder = PathBuf::from(data).join("NexusRemote").join("supervisor");
        nexus_service::log::start(&folder, "supervisor");
    }
    match nexus_service::run(SUPERVISOR_SERVICE, body) {
        Ok(()) => ExitCode::SUCCESS,
        Err(error) => {
            eprintln!("Esto lo arranca Windows como servicio, no una persona ({error}).");
            ExitCode::FAILURE
        }
    }
}

/// La cuenta en cuyo escritorio se puede poner un agente: `--cuenta S-1-5-21-...`.
///
/// Esta en la orden con la que Windows arranca el servicio, que solo cambia un
/// administrador.
fn owner() -> Result<Sid, String> {
    let mut args = std::env::args().skip(1);
    match (args.next().as_deref(), args.next(), args.next()) {
        (Some("--cuenta"), Some(sid), None) => Sid::parse(&sid).map_err(|e| e.to_string()),
        _ => Err("falta --cuenta con la cuenta de la persona".to_owned()),
    }
}

fn body(mut events: Events) -> Result<(), String> {
    let owner = owner()?;
    let runtime = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .map_err(|e| e.to_string())?;
    tracing::info!("el Supervisor empieza");
    runtime.block_on(async {
        let mut agents = Agents::new(owner);
        let mut missing = false;
        while !*events.stop.borrow() {
            let core = Expected::Service(CORE_SERVICE.to_owned());
            let pipe = tokio::select! {
                () = events.stopped() => break,
                pipe = connect(SUPERVISOR_PIPE, &core, PATIENCE) => pipe,
            };
            match pipe {
                Ok(pipe) => {
                    missing = false;
                    tracing::info!("el nucleo esta en marcha");
                    let channel = Channel::new(pipe, MESSAGE_BYTES);
                    if let Err(error) = agents.keep(channel, &mut events).await {
                        tracing::warn!(%error, "se corta el canal con el nucleo");
                    }
                    agents.dismiss().await;
                }
                Err(error) => {
                    if !missing {
                        tracing::warn!(%error, "el nucleo no esta; se sigue esperando");
                    }
                    missing = true;
                    tokio::time::sleep(CHECK).await;
                }
            }
        }
    });
    tracing::info!("el Supervisor termina");
    Ok(())
}

struct Agents {
    owner: Sid,
    current: Option<Agent>,
    /// Lo que se espera a lanzar el siguiente, y desde cuando.
    pause: Duration,
    ended: Option<Instant>,
    /// El ultimo motivo por el que no hubo agente, para no repetirlo cada segundo.
    reason: Option<String>,
}

impl Agents {
    fn new(owner: Sid) -> Self {
        Self {
            owner,
            current: None,
            pause: Duration::ZERO,
            ended: None,
            reason: None,
        }
    }

    /// Mantiene un agente mientras el nucleo siga ahi y no haya que parar.
    async fn keep(&mut self, mut core: Core, events: &mut Events) -> ChannelResult<()> {
        let mut tick = tokio::time::interval(CHECK);
        let mut stop = events.clone();
        loop {
            tokio::select! {
                () = stop.stopped() => return Ok(()),
                // No tiene nada que decir: o cerro, o no es lo que deberia.
                said = core.recv() => return said.map(drop),
                _ = tick.tick() => {}
                _ = events.sessions.changed() => {}
            }
            let over = self.current.as_ref().is_some_and(|agent| !agent.belongs());
            if over {
                // Primero se entera el nucleo: asi suelta las teclas y cierra lo suyo.
                core.send(&AgentNews { agent: None }).await?;
                self.dismiss().await;
            }
            if self.current.is_none() && self.may_launch() {
                match Agent::launch(&self.owner) {
                    Ok(agent) => {
                        self.reason = None;
                        let launched = Launched {
                            pid: agent.pid(),
                            account: self.owner.as_str().to_owned(),
                        };
                        tracing::info!(proceso = agent.pid(), "hay un agente nuevo");
                        // Se guarda antes de contarlo: mientras este abierto, su numero no
                        // puede pasar a otro programa.
                        self.current = Some(agent);
                        let agent = Some(launched);
                        core.send(&AgentNews { agent }).await?;
                    }
                    Err(reason) => {
                        if self.reason.as_ref() != Some(&reason) {
                            tracing::info!(motivo = %reason, "no hay agente");
                        }
                        self.reason = Some(reason);
                    }
                }
            }
        }
    }

    fn may_launch(&self) -> bool {
        self.ended.is_none_or(|at| at.elapsed() >= self.pause)
    }

    /// Espera a que el agente termine, y si no termina, lo termina.
    async fn dismiss(&mut self) {
        let Some(agent) = self.current.take() else {
            return;
        };
        let until = Instant::now() + FAREWELL;
        while agent.is_running() && Instant::now() < until {
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
        let lasted = agent.age();
        let forced = agent.is_running();
        // Al soltarlo, Windows termina lo que quede de el.
        drop(agent);
        self.pause = if lasted >= HEALTHY {
            Duration::ZERO
        } else {
            (self.pause * 2).clamp(CHECK, SLOWEST)
        };
        self.ended = Some(Instant::now());
        tracing::info!(duro = ?lasted, a_la_fuerza = forced, "el agente termino");
    }
}
