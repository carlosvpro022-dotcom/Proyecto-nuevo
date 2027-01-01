//! Como se llaman las piezas y sus canales. Todas tienen que usar los mismos nombres.

/// El servicio que habla con la red, sin privilegios.
pub const CORE_SERVICE: &str = "NexusRemoteNucleo";
/// Con lo que empiezan las tuberias por las que el nucleo atiende a un agente.
pub const AGENT_PIPES: &str = "NexusRemote.agente";
