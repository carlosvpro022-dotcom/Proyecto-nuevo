//! Como se llaman las piezas y sus canales, y lo que el Supervisor le dice al nucleo.
//! Todas tienen que usar lo mismo.

use serde::{Deserialize, Serialize};

/// El servicio que habla con la red, sin privilegios.
pub const CORE_SERVICE: &str = "NexusRemoteNucleo";
/// El servicio del sistema que lanza a los agentes.
pub const SUPERVISOR_SERVICE: &str = "NexusRemoteSupervisor";
/// El servicio que da a la red: la pagina y el servidor de senalizacion.
pub const ENTRY_SERVICE: &str = "NexusRemoteEntrada";
/// Con lo que empiezan las tuberias por las que el nucleo atiende a un agente.
pub const AGENT_PIPES: &str = "NexusRemote.agente";
/// La tuberia por la que el nucleo escucha al Supervisor.
pub const SUPERVISOR_PIPE: &str = "NexusRemote.supervisor";

/// Por donde la ventana de la persona habla con el nucleo.
pub const PANEL_PIPE: &str = "NexusRemote.ventana";
/// Lo mismo, para dar acceso: solo entra un administrador.
pub const PANEL_ADMIN_PIPE: &str = "NexusRemote.ventana.administrar";

/// Por donde el instalador le dice al nucleo quien es, la primera vez.
pub const FIRST_RUN_PIPE: &str = "NexusRemote.estreno";

/// Que agente hay ahora en la pantalla.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct AgentNews {
    /// `None` si no hay ninguno: nadie ha iniciado sesion, o esta cambiando.
    pub agent: Option<Launched>,
}

/// Un agente recien lanzado.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Launched {
    /// Su proceso. El Supervisor lo tiene abierto mientras dure, asi que el numero es suyo.
    pub pid: u32,
    /// La cuenta con la que corre.
    pub account: String,
}

/// Lo que se le puede decir al Supervisor: nada. No existe ningun valor de este tipo.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub enum Nothing {}
