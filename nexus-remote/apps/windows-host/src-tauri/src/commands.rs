//! Comandos que la interfaz puede invocar.
//!
//! Casi todo es [`panel`]: pasa lo que pide la interfaz al nucleo y devuelve su respuesta.
//! Aqui solo queda lo que no depende de el: como es este equipo y que esta hecho.

// La firma de un comando de Tauri la impone su macro.
#![allow(clippy::needless_pass_by_value, clippy::missing_errors_doc)]

use nexus_core::protocol::control::SystemStatus;
use nexus_core::{MonitorLayout, Permission};
use serde::Serialize;

use crate::Core;
use crate::error::UiError;
use crate::host::EngineStatus;
use crate::panel::{PanelAnswer, PanelAsk};

type CmdResult<T> = Result<T, UiError>;

/// Pide algo al nucleo.
#[tauri::command]
pub async fn panel(state: tauri::State<'_, Core>, ask: PanelAsk) -> PanelAnswer {
    state.answer(ask).await
}

/// Cierra esta ventana y la abre como administrador, que es quien puede dar acceso al
/// equipo cuando el nucleo es un servicio. Windows se lo pregunta a la persona; si dice
/// que no, esta se queda como esta.
#[tauri::command]
#[cfg_attr(not(windows), allow(unused_variables))]
pub fn reopen_as_admin(app: tauri::AppHandle) -> CmdResult<()> {
    #[cfg(windows)]
    {
        // La instalada, si la hay: esta copia puede estar en una carpeta en la que escribe
        // cualquier programa, y abrirla asi seria darle el permiso a el.
        let installed = nexus_service::Place::Programs
            .path()
            .map(|programs| programs.join(r"NexusRemote\nexus-host.exe"))
            .ok()
            .filter(|program| program.is_file());
        installed
            .map_or_else(std::env::current_exe, Ok)
            .and_then(|program| nexus_service::open_as_admin(&program, crate::RELIEF))
            .map_err(|error| UiError {
                code: "not_granted".to_owned(),
                message: format!("No se abrio como administrador: {error}"),
            })?;
        app.exit(0);
        Ok(())
    }
    #[cfg(not(windows))]
    Err(UiError {
        code: "not_granted".to_owned(),
        message: "Solo existe en Windows.".to_owned(),
    })
}

/// Devuelve el estado real del equipo.
#[tauri::command]
#[must_use]
pub fn system_status() -> SystemStatus {
    crate::system::read_status()
}

/// Enumera los monitores del equipo.
///
/// Donde no se puede, devuelve un error explicito en lugar de una lista vacia, que la
/// interfaz no podria distinguir de "este PC no tiene pantallas".
#[tauri::command]
pub fn list_monitors() -> CmdResult<MonitorLayout> {
    Ok(crate::host::list_monitors()?)
}

/// Comprueba si este equipo puede capturar la pantalla e inyectar entrada.
///
/// A diferencia de [`feature_matrix`], que describe el estado del proyecto, esto lo
/// intenta **en este equipo y ahora**, y devuelve lo que ocurrio.
#[tauri::command]
#[must_use]
pub fn engine_status() -> EngineStatus {
    crate::host::engine_status()
}

/// Hasta donde esta verificada una funcion.
///
/// Los tres valores corresponden a los niveles de verificacion del ADR-0007.
/// Un booleano no bastaria: hay codigo escrito y compilado para Windows que
/// nunca se ha ejecutado alli, y llamarlo "listo" seria mentir.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum FeatureState {
    /// Implementada y probada ejecutandola. Nivel 1.
    ///
    /// Lo de Windows se prueba en maquinas con Windows Server; no es lo mismo
    /// que el PC del propietario, y el detalle de cada funcion lo dice.
    Working,
    /// Implementada y compilada para Windows, pero **nunca ejecutada alli**.
    /// Nivel 2: el compilador verifico tipos y firmas, no el comportamiento.
    Unverified,
    /// Todavia no implementada.
    Pending,
}

/// Una funcion que el panel puede usar y hasta donde esta verificada.
#[derive(Debug, Serialize)]
pub struct FeatureStatus {
    /// Clave estable de la funcion.
    pub key: &'static str,
    /// Nombre legible.
    pub label: &'static str,
    /// Hasta donde esta verificada.
    pub state: FeatureState,
    /// Etapa en la que se implementa.
    pub stage: u8,
    /// Que falta exactamente, o que queda por comprobar.
    pub detail: &'static str,
}
/// Devuelve que funciones estan listas y que falta para las demas.
///
/// Esta en el codigo y no en la documentacion a proposito: el panel la usa para
/// no mostrar como terminado lo que no lo esta, y asi no puede quedarse
/// desfasada sin que se note. Cada entrada pendiente dice en que etapa llega y
/// que le falta.
///
/// Esta partida por etapas porque es como se lee y como se revisa.
#[tauri::command]
pub fn feature_matrix() -> Vec<FeatureStatus> {
    let mut todas = Vec::new();
    todas.extend(fundacion());
    todas.extend(motor_de_windows());
    todas.extend(comunicacion());
    todas.extend(funciones_avanzadas());
    todas
}

/// Etapa 1: fundacion, identidad y emparejamiento.
fn fundacion() -> Vec<FeatureStatus> {
    use FeatureState::Working;

    vec![
        FeatureStatus {
            key: "identity",
            label: "Identidad criptografica del host",
            state: Working,
            stage: 1,
            detail: "Par Ed25519 propio, persistente entre arranques. En Windows se guarda cifrada con DPAPI, comprobado en Windows Server.",
        },
        FeatureStatus {
            key: "pairing",
            label: "Emparejar un dispositivo",
            state: FeatureState::Working,
            stage: 3,
            detail: "El dispositivo abre el enlace del QR y pide permiso; una persona compara la huella en las dos pantallas y lo aprueba aqui. Comprobado con un navegador, el servidor y este mismo programa.",
        },
        FeatureStatus {
            key: "devices",
            label: "Dispositivos autorizados y revocacion",
            state: Working,
            stage: 1,
            detail: "Lista blanca en SQLite con permisos por dispositivo. Revocar corta la sesion abierta en menos de un segundo, y cambiar los permisos le afecta al momento.",
        },
        FeatureStatus {
            key: "system_info",
            label: "Informacion del equipo",
            state: Working,
            stage: 1,
            detail: "Datos reales del sistema. Falta detectar si la sesion esta bloqueada.",
        },
    ]
}

/// Etapa 2: el motor de captura y control de Windows.
fn motor_de_windows() -> Vec<FeatureStatus> {
    use FeatureState::Working;

    vec![
        FeatureStatus {
            key: "monitors",
            label: "Deteccion de monitores",
            state: Working,
            stage: 2,
            detail: "Resolucion, posicion y escala, leidas en Windows Server con una pantalla. Falta verla con varias y en este PC.",
        },
        FeatureStatus {
            key: "capture",
            label: "Captura de pantalla",
            state: Working,
            stage: 2,
            detail: "Windows Graphics Capture y Direct3D 11, a 29 imagenes por segundo en Windows Server. Falta medirla en este PC y con pantallas grandes.",
        },
        FeatureStatus {
            key: "input",
            label: "Control de raton y teclado",
            state: Working,
            stage: 2,
            detail: "SendInput. En Windows Server el cursor va al punto pedido, y un clic y un texto con acentos llegan a otra ventana. Falta comprobarlo en este PC. No llega a las ventanas abiertas como administrador.",
        },
    ]
}

/// Etapa 3: senalizacion y conexion entre dispositivos.
fn comunicacion() -> Vec<FeatureStatus> {
    use FeatureState::{Unverified, Working};

    vec![
        FeatureStatus {
            key: "signaling",
            label: "Canal de senalizacion propio",
            state: Working,
            stage: 3,
            detail: "Servidor y cliente probados contra sockets reales: autenticacion Ed25519,                      limite de intentos, enrutado entre los dos extremos y credenciales TURN                      temporales.",
        },
        FeatureStatus {
            key: "webrtc",
            label: "Conexion cifrada entre dispositivos",
            state: Working,
            stage: 3,
            detail: "ICE, DTLS y canal de datos comprobados de extremo a extremo: una orden                      enviada por un par llega cifrada al otro y se aplica.",
        },
        FeatureStatus {
            key: "sessions",
            label: "Atender sesiones",
            state: Working,
            stage: 3,
            detail: "El host decide cada peticion contra su registro, comprueba quien hay al otro lado y sirve la sesion. Una sesion abierta sigue aunque se caiga el servidor, y se puede cortar desde el Panel.",
        },
        FeatureStatus {
            key: "session_binding",
            label: "Autenticacion mutua atada al canal cifrado",
            state: Working,
            stage: 3,
            detail: "Cada extremo firma las dos huellas DTLS de la sesion. Si el servidor                      sustituye una para interceptar, la sesion se aborta.",
        },
        FeatureStatus {
            key: "reconnect",
            label: "Reconexion automatica tras un corte",
            state: Working,
            stage: 3,
            detail: "El bucle del host reintenta con espera creciente y vuelve a declararse \
                     disponible solo. Tras un corte, la sesion hay que volver a abrirla desde \
                     el dispositivo.",
        },
        FeatureStatus {
            key: "internet",
            label: "Conexion entre redes distintas con relay",
            state: Unverified,
            stage: 3,
            detail: "Comprobada entre dos redes simuladas, por camino directo y con el puerto abierto. Falta hacerlo desde una red movil de verdad, con su router y su dominio. El relay TURN nunca se ha ejecutado.",
        },
    ]
}

/// Etapa 5: las funciones de la sesion mas alla del escritorio.
///
/// El estado es el de la funcion entera, con alguien usandola desde un
/// dispositivo: por eso el portapapeles sigue sin darse por probado.
fn funciones_avanzadas() -> Vec<FeatureStatus> {
    use FeatureState::{Unverified, Working};

    vec![
        FeatureStatus {
            key: "video",
            label: "Transmision de la pantalla al dispositivo",
            // Tampoco es "probada": los pixeles son sinteticos y el navegador no
            // es el de un iPhone.
            state: Unverified,
            stage: 5,
            detail: "Un navegador ve la pantalla de un Windows Server y la controla con raton y teclado. Falta un iPhone de verdad, y este PC.",
        },
        FeatureStatus {
            key: "audio",
            label: "Audio del sistema",
            // El sonido de las pruebas es un tono, no el de un Windows.
            state: Unverified,
            stage: 5,
            detail: "Un navegador oye lo que suena en el equipo, solo si se le pide. Falta oirlo en un iPhone y con los altavoces de este PC.",
        },
        FeatureStatus {
            key: "files",
            label: "Transferencia de archivos",
            // Se ejecuta de verdad: una prueba mueve un archivo de varios
            // trozos por un canal WebRTC cifrado real y comprueba que llega
            // identico. Lo unico sin ejecutar en Windows es la lectura del
            // atributo de archivo oculto.
            state: Working,
            stage: 5,
            detail: "Listar, descargar y subir funcionan, con el contenido verificado por SHA-256. Desde el telefono, de momento, solo descargar; falta sobrescribir con confirmacion.",
        },
        FeatureStatus {
            key: "clipboard",
            label: "Portapapeles compartido",
            // Nivel 2 del ADR-0007: los limites y los permisos se prueban
            // ejecutandolos, pero las llamadas al portapapeles de Win32 solo
            // se han compilado en cruce, nunca ejecutado en Windows.
            state: Unverified,
            stage: 5,
            detail: "Escribirlo se ha comprobado en Windows Server; un texto que no quepa se rechaza en lugar de recortarse. La pagina del telefono lo usa al pulsar un boton, pero falta que vaya bien en Safari.",
        },
        FeatureStatus {
            key: "power",
            label: "Bloquear el PC",
            state: Unverified,
            stage: 5,
            detail: "Comprobado en Windows Server. Falta probarlo en este PC, y un boton en la pagina del telefono. Reiniciar y apagar no existen, por decision del propietario.",
        },
    ]
}

/// Devuelve el catalogo de permisos para la pantalla de seguridad.
#[tauri::command]
pub fn permission_catalog() -> Vec<serde_json::Value> {
    Permission::ALL
        .iter()
        .map(|permission| {
            serde_json::json!({
                "name": permission.name(),
                "sensitive": permission.is_sensitive(),
            })
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::HostService;

    #[test]
    fn la_matriz_de_funciones_es_coherente_con_el_plan_de_etapas() {
        let matrix = feature_matrix();
        assert!(!matrix.is_empty());

        for feature in &matrix {
            assert!(
                !feature.detail.is_empty(),
                "{} sin explicacion",
                feature.key
            );
            assert!(
                (1..=6).contains(&feature.stage),
                "{} en etapa {}",
                feature.key,
                feature.stage
            );

            match feature.state {
                // "Probado" solo vale para lo que se puede ejecutar y comprobar
                // alguna vez. El codigo de Windows se ejecuta en cada cambio en
                // maquinas con Windows Server; el de Apple (etapa 4) necesita
                // hardware que no hay.
                FeatureState::Working => assert!(
                    feature.stage != 4,
                    "{} dice estar probado, pero la etapa {} necesita hardware                      que no esta en el entorno de desarrollo",
                    feature.key,
                    feature.stage
                ),
                // "Sin verificar" y "pendiente" tienen que decir que falta.
                FeatureState::Unverified | FeatureState::Pending => assert!(
                    feature.detail.contains("falta") || feature.detail.contains("Falta"),
                    "{} no esta terminado y debe decir que falta: {}",
                    feature.key,
                    feature.detail
                ),
            }
        }
    }

    #[test]
    fn lo_probado_en_windows_dice_donde_y_que_falta() {
        // Que funcione en una maquina de GitHub no es que funcione en el PC del
        // propietario, y quien lo lee tiene que poder distinguirlo.
        for feature in feature_matrix().iter().filter(|f| f.stage == 2) {
            assert!(
                feature.detail.contains("Windows Server")
                    && feature.detail.contains("Falta")
                    && feature.detail.contains("este PC"),
                "{} debe decir donde se probo y que falta: {}",
                feature.key,
                feature.detail
            );
        }
    }

    #[test]
    fn lo_que_nadie_ha_visto_funcionar_entero_no_se_declara_probado() {
        // Imagen en un iPhone, y energia: nunca se han ejecutado enteras.
        for key in ["video", "clipboard", "power"] {
            let feature = feature_matrix()
                .into_iter()
                .find(|f| f.key == key)
                .expect("debe figurar");
            assert_eq!(feature.state, FeatureState::Unverified, "{key}");
        }
    }

    #[test]
    fn lo_que_depende_de_un_despliegue_no_se_declara_probado() {
        // La trampa de esta etapa: todo funciona en bucle local y es tentador
        // declarar que funciona desde Internet. No es lo mismo, y la diferencia
        // la nota el usuario cuando lo intenta desde fuera de casa.
        let internet = feature_matrix()
            .into_iter()
            .find(|f| f.key == "internet")
            .expect("debe figurar la conexion entre redes distintas");
        assert_eq!(internet.state, FeatureState::Unverified);
        assert!(
            internet.detail.contains("Falta") || internet.detail.contains("falta"),
            "debe decir que falta: {}",
            internet.detail
        );
    }

    #[test]
    fn el_host_no_anuncia_capacidades_que_no_tiene() {
        // Anunciar archivos haria que el controlador los ofreciese en
        // su interfaz para despues no funcionar.
        use nexus_core::Capability;
        let host = HostService::open_ephemeral(nexus_security::DeviceIdentity::generate(
            nexus_core::DeviceId::new(),
        ))
        .expect("host en memoria");
        let capabilities = host.capabilities();

        assert!(capabilities.has(Capability::ScreenStream));
        assert!(capabilities.has(Capability::RemoteInput));
        for todavia_no in [
            Capability::FileTransfer,
            Capability::ClipboardText,
            Capability::PowerControl,
        ] {
            assert!(
                !capabilities.has(todavia_no),
                "{todavia_no:?} no esta implementada y no debe anunciarse"
            );
        }
    }

    #[test]
    fn los_estados_se_serializan_como_los_espera_el_panel() {
        assert_eq!(
            serde_json::to_string(&FeatureState::Working).expect("ok"),
            "\"working\""
        );
        assert_eq!(
            serde_json::to_string(&FeatureState::Unverified).expect("ok"),
            "\"unverified\""
        );
        assert_eq!(
            serde_json::to_string(&FeatureState::Pending).expect("ok"),
            "\"pending\""
        );
    }

    #[test]
    fn the_permission_catalog_covers_every_permission() {
        let catalog = permission_catalog();
        assert_eq!(catalog.len(), Permission::ALL.len());

        assert!(
            catalog
                .iter()
                .all(|entry| entry["name"] != "reboot" && entry["name"] != "shutdown"),
            "reiniciar y apagar estan excluidos"
        );
    }
}
