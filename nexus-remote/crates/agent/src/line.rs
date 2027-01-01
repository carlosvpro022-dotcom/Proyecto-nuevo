//! Una via de preguntas y respuestas, y el aviso de que el enlace se acabo.

use std::sync::mpsc::{RecvTimeoutError, SyncSender, sync_channel};
use std::time::Duration;

use nexus_local_channel::Channel;
use nexus_local_channel::channel::Received;
use serde::Serialize;
use serde::de::DeserializeOwned;
use tokio::runtime::Handle;
use tokio::sync::{mpsc, watch};

use crate::wire::Stream;

/// Si el enlace se acabo. Lo comparten sus cinco vias.
#[derive(Debug, Clone)]
pub struct Ended(watch::Sender<bool>);

impl Ended {
    pub fn new() -> Self {
        Self(watch::Sender::new(false))
    }

    /// Lo da por acabado, para todas las vias.
    pub fn end(&self) {
        self.0.send_replace(true);
    }

    pub fn is_over(&self) -> bool {
        *self.0.borrow()
    }

    /// Espera a que se acabe.
    pub async fn wait(&self) {
        // Solo falla si no queda quien envie, y este mismo lo es.
        let _ = self.0.subscribe().wait_for(|ended| *ended).await;
    }
}

/// Da por acabado el enlace al soltarse: quien trabaja con el no se entera solo de que ya
/// nadie lo espera.
pub struct EndOnDrop(pub Ended);

impl Drop for EndOnDrop {
    fn drop(&mut self) {
        self.0.end();
    }
}

struct Job<Ask, Reply> {
    ask: Ask,
    data: Vec<u8>,
    reply: SyncSender<Received<Reply>>,
}

/// El extremo que pregunta.
pub struct Line<Ask, Reply> {
    jobs: mpsc::UnboundedSender<Job<Ask, Reply>>,
    ended: Ended,
    patience: Duration,
}

impl<Ask, Reply> Line<Ask, Reply>
where
    Ask: Serialize + Send + Sync + 'static,
    Reply: DeserializeOwned + Send + 'static,
{
    /// Pone la via a trabajar en `runtime`, que **no** puede ser el de quien pregunta:
    /// preguntar ocupa el hilo hasta que llega la respuesta.
    pub fn open(
        runtime: &Handle,
        mut channel: Channel<Stream, Reply, Ask>,
        ended: &Ended,
        patience: Duration,
    ) -> Self {
        let (jobs, mut inbox) = mpsc::unbounded_channel::<Job<Ask, Reply>>();
        let done = ended.clone();
        runtime.spawn(async move {
            loop {
                let job = tokio::select! {
                    () = done.wait() => break,
                    // El otro extremo no habla si no se le pregunta: o cerro, o no es
                    // quien deberia.
                    _ = channel.recv() => break,
                    job = inbox.recv() => job,
                };
                let Some(job) = job else { break };
                let exchange = async {
                    channel.send_with(&job.ask, &job.data).await?;
                    channel.recv_with().await
                };
                let answer = tokio::select! {
                    () = done.wait() => break,
                    answer = exchange => answer,
                };
                match answer {
                    Ok(Some(answer)) => {
                        let _ = job.reply.send(answer);
                    }
                    Ok(None) => break,
                    Err(error) => {
                        tracing::warn!(%error, "se corta el enlace con el agente");
                        break;
                    }
                }
            }
            done.end();
        });
        Self {
            jobs,
            ended: ended.clone(),
            patience,
        }
    }

    /// Pregunta y espera. `None` si ya no hay nadie al otro lado.
    ///
    /// Quien no contesta a tiempo se da por perdido: seguir esperando pararia la sesion.
    pub fn ask(&self, ask: Ask, data: Vec<u8>) -> Option<Received<Reply>> {
        // Con sitio para una: quien contesta no espera a quien ya se canso.
        let (reply, answer) = sync_channel(1);
        self.jobs.send(Job { ask, data, reply }).ok()?;
        match answer.recv_timeout(self.patience) {
            Ok(answer) => Some(answer),
            Err(RecvTimeoutError::Disconnected) => None,
            Err(RecvTimeoutError::Timeout) => {
                tracing::error!("el agente no contesta");
                self.ended.end();
                None
            }
        }
    }
}

/// El extremo que contesta. Ocupa el hilo hasta que el enlace se acabe.
pub fn answer<Ask, Reply>(
    runtime: &Handle,
    mut channel: Channel<Stream, Ask, Reply>,
    ended: &Ended,
    mut work: impl FnMut(Ask, &[u8]) -> (Reply, Vec<u8>),
) where
    Ask: DeserializeOwned,
    Reply: Serialize,
{
    runtime.block_on(async {
        loop {
            let asked = tokio::select! {
                () = ended.wait() => break,
                asked = channel.recv_with() => asked,
            };
            let sent = match asked {
                Ok(Some((ask, data))) => {
                    let (reply, data) = work(ask, &data);
                    channel.send_with(&reply, &data).await
                }
                Ok(None) => break,
                Err(error) => Err(error),
            };
            if let Err(error) = sent {
                tracing::warn!(%error, "se corta el enlace con el servicio");
                break;
            }
        }
    });
    ended.end();
}
