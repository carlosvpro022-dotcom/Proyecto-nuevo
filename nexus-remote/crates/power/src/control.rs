//! El rasgo de energia y los backends que no tocan el sistema.

use nexus_core::protocol::control::PowerAction;

use crate::error::{PowerError, PowerResult};

/// Ejecuta operaciones de energia sobre el equipo.
///
/// Es un rasgo para que el host use el del sistema y las pruebas uno que
/// anota: asi se prueba quien puede bloquear sin bloquear nada.
pub trait PowerControl: Send {
    /// Nombre estable del backend, para registros y diagnostico.
    fn name(&self) -> &'static str;

    /// Ejecuta la operacion.
    ///
    /// # Errors
    ///
    /// - [`PowerError::UnsupportedPlatform`] fuera de Windows.
    /// - [`PowerError::System`] si el sistema lo rechaza.
    fn execute(&mut self, action: PowerAction) -> PowerResult<()>;
}

/// Backend que anota lo que se le pide y no toca el equipo.
///
/// Es el que usan las pruebas: no pueden bloquear la maquina donde corren.
#[derive(Debug, Default, Clone)]
pub struct RecordingPower {
    executed: Vec<PowerAction>,
}

impl RecordingPower {
    /// Crea uno vacio.
    #[must_use]
    pub const fn new() -> Self {
        Self {
            executed: Vec::new(),
        }
    }

    /// Operaciones que se le han pedido, en orden.
    #[must_use]
    pub fn executed(&self) -> &[PowerAction] {
        &self.executed
    }
}

impl PowerControl for RecordingPower {
    fn name(&self) -> &'static str {
        "anotador"
    }

    fn execute(&mut self, action: PowerAction) -> PowerResult<()> {
        self.executed.push(action);
        Ok(())
    }
}

/// Backend de las plataformas que no tienen energia implementada.
///
/// Falla de forma explicita en lugar de devolver exito sin hacer nada. Un
/// «bloqueado» que no bloquea seria peor que un error.
#[derive(Debug, Default)]
pub struct UnsupportedPower;

impl PowerControl for UnsupportedPower {
    fn name(&self) -> &'static str {
        "no-disponible"
    }

    fn execute(&mut self, _action: PowerAction) -> PowerResult<()> {
        Err(PowerError::UnsupportedPlatform {
            platform: std::env::consts::OS,
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn el_anotador_guarda_lo_que_se_le_pide_sin_tocar_nada() {
        let mut power = RecordingPower::new();
        assert_eq!(power.executed(), []);

        power.execute(PowerAction::Lock).expect("anota");
        assert_eq!(power.executed(), [PowerAction::Lock]);
    }

    #[test]
    fn fuera_de_windows_falla_diciendo_por_que() {
        let mut power = UnsupportedPower;
        assert_eq!(power.name(), "no-disponible");
        assert!(matches!(
            power.execute(PowerAction::Lock).unwrap_err(),
            PowerError::UnsupportedPlatform { .. }
        ));
    }
}
