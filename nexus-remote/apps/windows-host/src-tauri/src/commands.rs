//! Comandos que la interfaz puede invocar.
//!
//! Cada comando es una funcion fina: valida lo que llega de la interfaz,
//! delega en [`HostService`](crate::host::HostService) y traduce el error a
//! algo que el panel pueda mostrar. Las reglas no viven aqui, viven en el
//! servicio, que es donde estan probadas.
//!
//! Los tipos de retorno son estructuras propias y no los tipos internos: asi
//! cambiar una estructura interna no rompe la interfaz en silencio, y se decide
//! explicitamente que se expone. En particular, **nunca se expone la clave
//! privada del host**, solo su huella.
//!
//! ## Contrato de errores
//!
//! Todos los comandos devuelven [`UiError`], con un codigo estable y un
//! mensaje legible. Los codigos posibles estan enumerados en
//! [`crate::error::UiError`]: `database`, `io`, `security`, `capture`,
//! `unknown_device`, `no_pairing_open`, `pairing_changed` e `invalid_input`.

// La firma de un comando de Tauri la impone su macro: el estado se recibe por
// valor y el resultado debe ser serializable. Ninguno de estos dos lints puede
// atenderse sin romper la integracion, y el contrato de errores esta descrito
// arriba en lugar de repetirlo en cada funcion.
#![allow(clippy::needless_pass_by_value, clippy::missing_errors_doc)]

use std::sync::Mutex;

use nexus_core::protocol::control::SystemStatus;
use nexus_core::{DeviceId, MonitorLayout, Permission, PermissionSet, Timestamp};
use serde::{Deserialize, Serialize};

use crate::error::{HostError, UiError};
use crate::host::{EngineStatus, HostService};
use crate::signaling::SignalingProbe;

/// Estado compartido de la aplicacion Tauri.
pub struct AppState {
    /// Servicio del host tras un cerrojo: los comandos llegan desde varios
    /// hilos y el servicio tiene estado mutable (el emparejamiento abierto).
    ///
    /// Va en `Arc` porque la tarea que vigila el bucle del host tambien escribe
    /// en el historial, y no puede tomar prestado el estado de Tauri.
    pub host: std::sync::Arc<Mutex<HostService>>,
    /// Bucle del host, si esta en marcha.
    pub runtime: Mutex<Option<crate::supervisor::RuntimeHandle>>,
    /// Confirmaciones pendientes, compartidas con la sesion en curso.
    ///
    /// Vive aqui y no dentro del bucle porque las dos mitades de una
    /// confirmacion ocurren en sitios distintos: la pide el dispositivo
    /// remoto y la aprueba una persona en esta ventana.
    pub confirmations: crate::confirmation::SharedConfirmations,
    /// El timbre: sesiones que esperan a que alguien las acepte aqui.
    pub door: crate::door::SessionDoor,
    /// Con lo que se corta la sesion en curso desde esta ventana.
    pub cut: crate::cut::SessionCut,
}

impl AppState {
    /// Crea el estado con el servicio ya abierto.
    #[must_use]
    pub fn new(host: HostService) -> Self {
        Self {
            host: std::sync::Arc::new(Mutex::new(host)),
            runtime: Mutex::new(None),
            confirmations: crate::confirmation::SharedConfirmations::new(),
            door: crate::door::SessionDoor::new(),
            cut: crate::cut::SessionCut::new(),
        }
    }
}

/// Resumen del host para el panel.
#[derive(Debug, Serialize)]
pub struct HostSummary {
    /// Identificador del host.
    pub device_id: String,
    /// Huella corta de su clave publica, para comparar a ojo.
    pub fingerprint: String,
    /// Huella completa, para el registro de auditoria.
    pub fingerprint_full: String,
    /// Nombre del equipo.
    pub hostname: String,
    /// Sistema operativo.
    pub os_description: String,
    /// Version de la aplicacion.
    pub app_version: String,
    /// Version del protocolo.
    pub protocol_version: u16,
    /// URL del servidor de senalizacion, si esta configurada.
    pub signaling_url: Option<String>,
    /// Numero de dispositivos activos.
    pub active_devices: usize,
    /// Numero de dispositivos revocados.
    pub revoked_devices: usize,
    /// Si la clave privada de este host esta cifrada en disco.
    pub key_protected: bool,
    /// Como esta protegida, o por que no lo esta.
    pub key_detail: String,
    /// Si empieza a atender sola al abrirse.
    pub attend_on_open: bool,
}

/// Dispositivo tal como lo ve el panel.
#[derive(Debug, Serialize)]
pub struct DeviceSummary {
    /// Identificador.
    pub id: String,
    /// Nombre visible, ya normalizado.
    pub name: String,
    /// Plataforma legible.
    pub platform: String,
    /// Huella corta de su clave publica.
    pub fingerprint: String,
    /// Marca de emparejamiento en milisegundos.
    pub paired_at_ms: u64,
    /// Ultima conexion, si hubo.
    pub last_seen_ms: Option<u64>,
    /// Si esta revocado.
    pub revoked: bool,
    /// Si tiene acceso desatendido.
    pub unattended_access: bool,
    /// Permisos concedidos, por nombre.
    pub permissions: Vec<String>,
}

/// Emparejamiento abierto tal como lo ve el panel.
#[derive(Debug, Serialize)]
pub struct PairingView {
    /// Identificador del emparejamiento.
    pub pairing_id: String,
    /// Enlace que abre el dispositivo. Es el contenido del QR.
    pub link: String,
    /// Caducidad en milisegundos.
    pub expires_at_ms: u64,
}

/// Lo que espera a que una persona de este PC decida.
#[derive(Debug, Default, Serialize)]
pub struct PendingRequests {
    /// Un dispositivo nuevo que pide permiso.
    pub pairing: Option<PairingRequestView>,
    /// Un dispositivo ya emparejado que quiere conectarse.
    pub session: Option<SessionRequestView>,
}

/// Un dispositivo nuevo que pide permiso.
#[derive(Debug, Serialize)]
pub struct PairingRequestView {
    /// Nombre que declara, ya normalizado.
    pub name: String,
    /// Plataforma que declara.
    pub platform: String,
    /// Huella que hay que comparar con la del dispositivo.
    pub fingerprint: String,
    /// Huella completa: es lo que se aprueba.
    pub fingerprint_full: String,
}

/// Un dispositivo emparejado que quiere conectarse.
#[derive(Debug, Serialize)]
pub struct SessionRequestView {
    /// Sesion que pide.
    pub session_id: String,
    /// Nombre del dispositivo.
    pub name: String,
    /// Permisos que tendria, por nombre.
    pub permissions: Vec<String>,
    /// Cuando deja de esperarse respuesta, en milisegundos.
    pub expires_at_ms: u64,
}

/// Perfil de permisos que la persona elige al emparejar.
#[derive(Debug, Clone, Copy, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum PermissionProfile {
    /// Solo ver la pantalla.
    ViewOnly,
    /// Control de escritorio sin administracion.
    Standard,
    /// Todo, incluida administracion del equipo.
    Full,
}

impl From<PermissionProfile> for PermissionSet {
    fn from(profile: PermissionProfile) -> Self {
        match profile {
            PermissionProfile::ViewOnly => Self::view_only(),
            PermissionProfile::Standard => Self::standard(),
            PermissionProfile::Full => Self::full(),
        }
    }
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

type CmdResult<T> = Result<T, UiError>;

/// Devuelve el resumen del host con datos reales del equipo.
#[tauri::command]
pub fn host_summary(state: tauri::State<'_, AppState>) -> CmdResult<HostSummary> {
    with_host(&state, build_host_summary)
}

/// Construye el resumen del host.
///
/// Esta separado del comando para que el volcado de verificacion
/// (`examples/volcado_ui.rs`) produzca exactamente los mismos datos que ve el
/// panel, sin posibilidad de que diverjan.
///
/// # Errors
///
/// [`HostError::Database`] si la lectura del almacen local falla.
pub fn build_host_summary(host: &mut HostService) -> crate::error::HostResult<HostSummary> {
    let status = crate::system::read_status();
    let devices = host.list_devices()?;
    let public_key = host.public_key();

    Ok(HostSummary {
        device_id: host.device_id().to_string(),
        fingerprint: public_key.short_fingerprint(),
        fingerprint_full: public_key.fingerprint(),
        hostname: status.hostname,
        os_description: status.os_description,
        app_version: env!("CARGO_PKG_VERSION").to_owned(),
        protocol_version: nexus_core::PROTOCOL_VERSION,
        signaling_url: host.signaling_url()?,
        active_devices: devices.iter().filter(|d| d.is_active()).count(),
        revoked_devices: devices.iter().filter(|d| !d.is_active()).count(),
        key_protected: host.key_state().protected,
        key_detail: host.key_state().detail.clone(),
        attend_on_open: host.attend_on_open()?,
    })
}

/// Devuelve el estado real del equipo.
#[tauri::command]
pub fn system_status() -> SystemStatus {
    crate::system::read_status()
}

/// Lista los dispositivos autorizados.
#[tauri::command]
pub fn list_devices(state: tauri::State<'_, AppState>) -> CmdResult<Vec<DeviceSummary>> {
    with_host(&state, |host| {
        Ok(host.list_devices()?.into_iter().map(to_summary).collect())
    })
}

/// Abre un emparejamiento y devuelve el enlace del QR.
#[tauri::command]
pub fn open_pairing(
    state: tauri::State<'_, AppState>,
    profile: PermissionProfile,
    unattended_access: bool,
) -> CmdResult<PairingView> {
    with_host(&state, |host| {
        let now = Timestamp::now();
        host.open_pairing(profile.into(), unattended_access, now)?;
        build_pairing_view(host, now)?.ok_or(HostError::NoPairingOpen)
    })
}

/// Devuelve el emparejamiento abierto, si sigue vigente.
#[tauri::command]
pub fn current_pairing(state: tauri::State<'_, AppState>) -> CmdResult<Option<PairingView>> {
    with_host(&state, |host| build_pairing_view(host, Timestamp::now()))
}

/// Construye la vista del emparejamiento abierto, si lo hay.
///
/// Separada del comando por lo mismo que [`build_host_summary`].
///
/// # Errors
///
/// [`HostError::InvalidInput`] si la URL del servidor no sirve para un enlace.
pub fn build_pairing_view(
    host: &mut HostService,
    now: Timestamp,
) -> crate::error::HostResult<Option<PairingView>> {
    let Some(window) = host.current_pairing(now).cloned() else {
        return Ok(None);
    };
    Ok(Some(PairingView {
        pairing_id: window.id.to_string(),
        link: host.pairing_link(now)?,
        expires_at_ms: window.expires_at.0,
    }))
}

/// Construye la vista del dispositivo que espera permiso, si lo hay.
pub fn build_pairing_request(host: &mut HostService, now: Timestamp) -> Option<PairingRequestView> {
    host.pending_pairing(now).map(|r| PairingRequestView {
        name: r.info.sanitized_name(),
        platform: r.info.platform.label().to_owned(),
        fingerprint: r.fingerprint,
        fingerprint_full: r.fingerprint_full,
    })
}

/// Lo que espera a que alguien decida en este PC.
#[tauri::command]
pub fn pending_requests(state: tauri::State<'_, AppState>) -> CmdResult<PendingRequests> {
    let now = Timestamp::now();
    let session = state.door.caller(now).map(|c| SessionRequestView {
        session_id: c.session_id.to_string(),
        name: c.name,
        permissions: crate::supervisor::permission_names(&c.permissions),
        expires_at_ms: c.expires_at.0,
    });
    with_host(&state, |host| {
        Ok(PendingRequests {
            pairing: build_pairing_request(host, now),
            session,
        })
    })
}

/// Autoriza al dispositivo cuya huella completa es esta.
#[tauri::command]
pub fn approve_pairing(
    state: tauri::State<'_, AppState>,
    fingerprint_full: String,
) -> CmdResult<DeviceSummary> {
    with_host(&state, |host| {
        host.approve_pairing(&fingerprint_full, Timestamp::now())
            .map(to_summary)
    })
}

/// Rechaza al dispositivo que espera y cierra la ventana.
#[tauri::command]
pub fn refuse_pairing(state: tauri::State<'_, AppState>) -> CmdResult<bool> {
    with_host(&state, |host| Ok(host.refuse_pairing()))
}

/// Acepta o no la sesion que pide un dispositivo emparejado.
///
/// Devuelve `false` si ya no esperaba nadie.
#[tauri::command]
pub fn answer_session(
    state: tauri::State<'_, AppState>,
    session_id: String,
    accept: bool,
) -> CmdResult<bool> {
    let id = session_id
        .parse()
        .map_err(|_| HostError::InvalidInput("identificador de sesion no valido".to_owned()))?;
    Ok(state.door.answer(id, accept, Timestamp::now()))
}

/// Cancela el emparejamiento abierto.
#[tauri::command]
pub fn cancel_pairing(state: tauri::State<'_, AppState>) -> CmdResult<bool> {
    with_host(&state, |host| Ok(host.cancel_pairing()))
}

/// Revoca un dispositivo.
#[tauri::command]
pub fn revoke_device(state: tauri::State<'_, AppState>, device_id: String) -> CmdResult<()> {
    with_host(&state, |host| {
        host.revoke_device(parse_device_id(&device_id)?, Timestamp::now())
    })
}

/// Borra un dispositivo. Lo que hizo sigue en el historial.
#[tauri::command]
pub fn delete_device(state: tauri::State<'_, AppState>, device_id: String) -> CmdResult<()> {
    with_host(&state, |host| {
        host.delete_device(parse_device_id(&device_id)?)
    })
}

/// Cambia el perfil de permisos de un dispositivo.
#[tauri::command]
pub fn set_device_profile(
    state: tauri::State<'_, AppState>,
    device_id: String,
    profile: PermissionProfile,
) -> CmdResult<DeviceSummary> {
    with_host(&state, |host| {
        let record = host.set_device_permissions(parse_device_id(&device_id)?, profile.into())?;
        Ok(to_summary(record))
    })
}

/// Guarda la URL del servidor de senalizacion.
#[tauri::command]
pub fn set_signaling_url(state: tauri::State<'_, AppState>, url: String) -> CmdResult<()> {
    with_host(&state, |host| host.set_signaling_url(&url))
}

/// Enumera los monitores del host.
///
/// Mientras no exista el backend de Windows devuelve un error explicito en
/// lugar de una lista vacia, que la interfaz no podria distinguir de "este PC
/// no tiene pantallas".
#[tauri::command]
pub fn list_monitors(state: tauri::State<'_, AppState>) -> CmdResult<MonitorLayout> {
    with_host(&state, |host| host.list_monitors())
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
            label: "Bloquear, reiniciar y apagar",
            // Nivel 2 del ADR-0007 por las llamadas al sistema. Lo que decide
            // si se llega a ellas —el permiso y la confirmacion de una
            // persona— si se prueba ejecutandolo, y a fondo: una prueba
            // comprueba que con el token en la mano, sin aprobacion, no se
            // apaga nada.
            state: Unverified,
            stage: 5,
            detail: "Bloquear se ha comprobado en Windows Server. Reiniciar y apagar estan excluidos por decision del propietario: no se van a ampliar. Falta decidir si se retira lo que ya habia, que exige aprobarlo en este PC y nunca se ha ejecutado.",
        },
    ]
}

/// Comprueba si este equipo puede capturar la pantalla e inyectar entrada.
///
/// A diferencia de [`feature_matrix`], que describe el estado del proyecto,
/// esto comprueba **este equipo concreto ahora mismo**: intenta enumerar las
/// pantallas y crear el inyector, y devuelve lo que ocurrio.
#[tauri::command]
pub fn engine_status(state: tauri::State<'_, AppState>) -> CmdResult<EngineStatus> {
    with_host(&state, |host| Ok(host.engine_status()))
}

/// Intenta conectarse al servidor de senalizacion configurado.
///
/// A diferencia de [`feature_matrix`], esto **no describe el proyecto**: se
/// conecta de verdad, se autentica y se declara disponible, y devuelve lo que
/// ocurrio. Es la forma de comprobar un despliegue sin tener todavia un iPad al
/// otro lado.
///
/// El testigo de alta se pasa desde la interfaz y no se guarda en ningun sitio:
/// hace falta una sola vez, en la primera conexion de este host.
///
/// # Errors
///
/// [`HostError::InvalidInput`] si no hay direccion configurada. Un fallo de red
/// o un rechazo del servidor **no** son errores: vienen dentro del resultado
/// con su explicacion, que es justamente lo que se quiere ver.
#[tauri::command]
pub async fn check_signaling(
    state: tauri::State<'_, AppState>,
    enrollment_token: Option<String>,
) -> CmdResult<SignalingProbe> {
    // Todo lo que hace falta se saca con el cerrojo tomado y se suelta antes de
    // tocar la red: retenerlo durante una espera dejaria el panel bloqueado.
    let prepared = with_host(&state, |host| {
        let url = host.signaling_url()?.ok_or_else(|| {
            HostError::InvalidInput(
                "falta configurar la direccion del servidor de senalizacion".to_owned(),
            )
        })?;
        let monitors = host.list_monitors().map_or(1, |layout| {
            u8::try_from(layout.0.len()).unwrap_or(u8::MAX).max(1)
        });
        Ok((
            url,
            host.describe_self(),
            host.capabilities(),
            host.duplicate_identity()?,
            monitors,
        ))
    })?;

    let (url, device, capabilities, identity, monitors) = prepared;
    Ok(crate::signaling::probe(
        &url,
        &device,
        &capabilities,
        &identity,
        enrollment_token.as_deref(),
        monitors,
    )
    .await)
}

/// Arranca el bucle que atiende sesiones.
///
/// A partir de aqui el host esta localizable y un dispositivo emparejado puede
/// abrir sesion. El bucle decide cada peticion contra el registro local, no
/// contra lo que diga el servidor.
///
/// # Errors
///
/// - [`HostError::InvalidInput`] si ya esta en marcha o falta la direccion del
///   servidor.
/// - [`HostError::Security`] si la identidad del host no se puede reconstruir.
#[tauri::command]
pub fn start_host(
    state: tauri::State<'_, AppState>,
    enrollment_token: Option<String>,
) -> CmdResult<crate::supervisor::RuntimeStatus> {
    start_attending(&state, enrollment_token)
}

/// Decide si la aplicacion empieza a atender sola al abrirse.
///
/// # Errors
///
/// [`HostError::Database`] si la escritura falla.
#[tauri::command]
pub fn set_attend_on_open(state: tauri::State<'_, AppState>, attend: bool) -> CmdResult<()> {
    with_host(&state, |host| host.set_attend_on_open(attend))
}

/// Empieza a atender si asi se dejo configurado.
///
/// No falla: un arranque que no puede atender deja la ventana abierta, que es
/// donde se arregla.
pub fn attend_if_configured(state: &AppState) {
    match with_host(state, |host| host.attend_on_open()) {
        Ok(false) => {}
        Ok(true) => {
            if let Err(error) = start_attending(state, None) {
                tracing::warn!(?error, "no se pudo empezar a atender al abrir");
            }
        }
        Err(error) => tracing::warn!(?error, "no se pudo leer la configuracion"),
    }
}

/// Deja de atender porque la aplicacion se cierra.
pub fn stop_for_exit(state: &AppState) {
    // Se saca del cerrojo: la espera no puede retenerlo.
    let marcha = lock(&state.runtime).take();
    if let Some(mut handle) = marcha
        && !handle.stop_and_wait(EXIT_LIMIT)
    {
        tracing::warn!("la aplicacion se cierra sin haber terminado la sesion en curso");
    }
}

/// Lo mas que se retrasa el cierre de la aplicacion por una sesion abierta.
const EXIT_LIMIT: std::time::Duration = std::time::Duration::from_secs(5);

fn start_attending(
    state: &AppState,
    enrollment_token: Option<String>,
) -> CmdResult<crate::supervisor::RuntimeStatus> {
    {
        let marcha = lock(&state.runtime);
        if marcha.as_ref().is_some_and(|h| h.status().running) {
            return Err(crate::supervisor::already_running().into());
        }
    }

    let (config, identity) = with_host(state, |host| {
        let url = host.signaling_url()?.ok_or_else(|| {
            HostError::InvalidInput(
                "falta configurar la direccion del servidor de senalizacion".to_owned(),
            )
        })?;
        // Los monitores se leen al arrancar: una sesion no puede resolver
        // coordenadas sin saber como esta la pantalla.
        let monitors = host.list_monitors().unwrap_or_else(|error| {
            tracing::warn!(%error, "sin monitores detectados; se usara una pantalla ficticia");
            nexus_core::MonitorLayout(Vec::new())
        });
        let (udp_port, public_endpoint) = host.network_exposure()?;
        Ok((
            crate::runtime::RuntimeConfig {
                url,
                device: host.describe_self(),
                enrollment_token,
                monitors,
                udp_port,
                public_endpoint,
                shared_roots: host.shared_roots()?,
            },
            host.duplicate_identity()?,
        ))
    })?;

    let (shutdown, status, handle) = crate::supervisor::prepare();
    let (events, inbox) = tokio::sync::mpsc::channel(64);

    let runtime = crate::runtime::HostRuntime::new(
        config,
        identity,
        std::sync::Arc::new(crate::supervisor::StoreLookup::new(std::sync::Arc::clone(
            &state.host,
        ))),
        std::sync::Arc::new(crate::runtime::PlatformInjectors),
        events,
    )
    .with_confirmations(state.confirmations.clone())
    .with_pairing(std::sync::Arc::new(crate::supervisor::StoreLookup::new(
        std::sync::Arc::clone(&state.host),
    )))
    .with_door(state.door.clone())
    .with_cut(state.cut.clone());

    let compartido = std::sync::Arc::clone(&state.host);
    let estado = std::sync::Arc::clone(&status);
    tauri::async_runtime::spawn(async move {
        crate::supervisor::consume(inbox, estado, compartido).await;
    });
    tauri::async_runtime::spawn(async move {
        runtime
            .run(async {
                let _ = shutdown.await;
            })
            .await;
    });

    let resumen = handle.status();
    *lock(&state.runtime) = Some(handle);
    Ok(resumen)
}

/// Deja de atender sesiones.
///
/// La sesion en curso, si la hay, se cierra de forma ordenada.
///
/// # Errors
///
/// No falla.
#[tauri::command]
pub fn stop_host(state: tauri::State<'_, AppState>) -> CmdResult<crate::supervisor::RuntimeStatus> {
    let mut marcha = lock(&state.runtime);
    if let Some(handle) = marcha.as_mut() {
        handle.stop();
    }
    *marcha = None;
    Ok(crate::supervisor::RuntimeStatus::stopped())
}

/// Corta la sesion en curso. El equipo sigue atendiendo.
///
/// No falla si esa sesion ya habia terminado: es lo que se queria.
///
/// # Errors
///
/// [`HostError::InvalidInput`] si el identificador no es valido.
#[tauri::command]
pub fn cut_session(state: tauri::State<'_, AppState>, session_id: String) -> CmdResult<()> {
    let id = session_id
        .parse()
        .map_err(|_| HostError::InvalidInput("identificador de sesion no valido".to_owned()))?;
    state.cut.cut(id);
    Ok(())
}

/// Devuelve que esta haciendo el bucle del host.
///
/// # Errors
///
/// No falla.
#[tauri::command]
pub fn runtime_status(
    state: tauri::State<'_, AppState>,
) -> CmdResult<crate::supervisor::RuntimeStatus> {
    Ok(lock(&state.runtime).as_ref().map_or_else(
        crate::supervisor::RuntimeStatus::stopped,
        crate::supervisor::RuntimeHandle::status,
    ))
}

/// Guarda como se expone este equipo a la red.
///
/// Solo hace falta cuando el servidor esta en este mismo PC y se alcanza desde
/// fuera abriendo un puerto en el router.
///
/// # Errors
///
/// - [`HostError::InvalidInput`] si el puerto esta reservado al sistema.
/// - [`HostError::Database`] si la escritura falla.
#[tauri::command]
pub fn set_network_exposure(
    state: tauri::State<'_, AppState>,
    udp_port: u16,
    public_endpoint: Option<String>,
) -> CmdResult<()> {
    with_host(&state, |host| {
        host.set_network_exposure(udp_port, public_endpoint.as_deref())
    })
}

/// Devuelve como se expone este equipo a la red.
#[derive(Debug, Serialize)]
pub struct NetworkExposure {
    /// Puerto UDP fijo, o 0 si lo elige el sistema.
    pub udp_port: u16,
    /// Direccion publica declarada, si la hay.
    pub public_endpoint: Option<String>,
}

/// Lee como se expone este equipo a la red.
///
/// # Errors
///
/// [`HostError::Database`] si la lectura falla.
#[tauri::command]
pub fn network_exposure(state: tauri::State<'_, AppState>) -> CmdResult<NetworkExposure> {
    with_host(&state, |host| {
        let (udp_port, public_endpoint) = host.network_exposure()?;
        Ok(NetworkExposure {
            udp_port,
            public_endpoint,
        })
    })
}

/// Una carpeta compartida tal como la ve y la edita el panel.
#[derive(Debug, Serialize, serde::Deserialize)]
pub struct SharedFolder {
    /// Nombre que vera quien se conecte.
    pub label: String,
    /// Ruta en este equipo.
    pub path: String,
    /// Si se permite escribir dentro, no solo leer.
    pub writable: bool,
}

/// Guarda las carpetas que este equipo comparte.
///
/// Reemplaza la lista entera; una lista vacia deja el equipo sin compartir
/// nada. Es una concesion aparte de los permisos de cada dispositivo: un
/// dispositivo con permiso de archivos no ve nada hasta que aqui haya una
/// carpeta, y solo ve lo que haya en ella.
///
/// # Errors
///
/// - [`HostError::InvalidInput`] si alguna carpeta no existe, no es absoluta,
///   es la raiz de un disco o no tiene nombre.
/// - [`HostError::Database`] si la escritura falla.
#[tauri::command]
pub fn set_shared_folders(
    state: tauri::State<'_, AppState>,
    folders: Vec<SharedFolder>,
) -> CmdResult<()> {
    let roots: Vec<nexus_file_transfer::SharedRoot> = folders
        .into_iter()
        .map(|folder| nexus_file_transfer::SharedRoot {
            label: folder.label,
            path: std::path::PathBuf::from(folder.path),
            writable: folder.writable,
        })
        .collect();
    with_host(&state, |host| host.set_shared_roots(&roots))
}

/// Lee las carpetas que este equipo comparte.
///
/// # Errors
///
/// [`HostError::Database`] si la lectura falla.
#[tauri::command]
pub fn shared_folders(state: tauri::State<'_, AppState>) -> CmdResult<Vec<SharedFolder>> {
    with_host(&state, |host| {
        Ok(host
            .shared_roots()?
            .into_iter()
            .map(|root| SharedFolder {
                label: root.label,
                path: root.path.to_string_lossy().into_owned(),
                writable: root.writable,
            })
            .collect())
    })
}

/// Una confirmacion que espera a que alguien decida en este PC.
#[derive(Debug, Serialize)]
pub struct PendingConfirmation {
    /// Identificador publico, el que se devuelve al aprobar o rechazar.
    pub id: String,
    /// Que se va a hacer, en lenguaje llano.
    pub prompt: String,
    /// Codigo estable de la operacion.
    pub action: String,
    /// Cuando se pidio, en milisegundos desde la epoca.
    pub requested_at_ms: u64,
}

/// Lee la confirmacion pendiente, si la hay.
///
/// El panel la consulta para poder mostrarla. Nunca devuelve el token: ese es
/// de quien pidio la operacion, y el panel no lo necesita para nada.
#[tauri::command]
#[must_use]
pub fn pending_confirmation(state: tauri::State<'_, AppState>) -> Option<PendingConfirmation> {
    state
        .confirmations
        .pending(nexus_core::Timestamp::now())
        .map(|p| PendingConfirmation {
            id: p.id,
            prompt: p.prompt,
            action: p.action.required_permission().name().to_owned(),
            requested_at_ms: p.created_at.0,
        })
}

/// Una persona de este PC aprueba la operacion.
///
/// Devuelve `false` si el identificador ya no corresponde a ninguna viva, que
/// es lo que pasa si caduco o si el dispositivo cerro la sesion mientras
/// tanto.
#[tauri::command]
pub fn approve_confirmation(state: tauri::State<'_, AppState>, id: String) -> bool {
    let aprobada = state
        .confirmations
        .approve(&id, nexus_core::Timestamp::now());
    if aprobada {
        tracing::warn!(%id, "una persona aprobo una operacion de energia en el host");
    }
    aprobada
}

/// Una persona de este PC rechaza la operacion.
#[tauri::command]
pub fn refuse_confirmation(state: tauri::State<'_, AppState>, id: String) -> bool {
    state
        .confirmations
        .refuse(&id, nexus_core::Timestamp::now())
}

/// Devuelve las sesiones mas recientes del historial.
///
/// # Errors
///
/// [`HostError::Database`] si la lectura falla.
#[tauri::command]
pub fn session_history(
    state: tauri::State<'_, AppState>,
) -> CmdResult<Vec<crate::store::SessionRow>> {
    with_host(&state, |host| host.store().list_sessions(100))
}

/// Devuelve los intentos de entrar que no salieron adelante.
///
/// # Errors
///
/// [`HostError::Database`] si la lectura falla.
#[tauri::command]
pub fn refused_attempts(
    state: tauri::State<'_, AppState>,
) -> CmdResult<Vec<crate::store::RefusalRow>> {
    with_host(&state, |host| host.store().list_refusals(100))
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
                "needs_confirmation": permission.requires_host_confirmation(),
            })
        })
        .collect()
}

/// Toma un cerrojo recuperando el estado si estaba envenenado.
fn lock<T>(cerrojo: &Mutex<T>) -> std::sync::MutexGuard<'_, T> {
    cerrojo
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner)
}

fn with_host<T, F>(state: &AppState, action: F) -> CmdResult<T>
where
    F: FnOnce(&mut HostService) -> crate::error::HostResult<T>,
{
    // Un cerrojo envenenado significa que un comando anterior entro en panico.
    // Se recupera el estado en lugar de propagar el panico: el panel debe seguir
    // respondiendo, y el servicio no guarda invariantes que un panico rompa.
    let mut host = match state.host.lock() {
        Ok(guard) => guard,
        Err(poisoned) => {
            tracing::error!("el cerrojo del host estaba envenenado; se recupera el estado");
            poisoned.into_inner()
        }
    };
    action(&mut host).map_err(UiError::from)
}

fn parse_device_id(raw: &str) -> crate::error::HostResult<DeviceId> {
    raw.parse::<DeviceId>().map_err(|_| {
        HostError::InvalidInput(format!("identificador de dispositivo invalido: {raw}"))
    })
}

/// Traduce un dispositivo del almacen a lo que ve el panel.
///
/// Expone la huella de la clave publica y nunca la clave privada, que el host
/// no entrega a nadie.
#[must_use]
pub fn to_summary(record: nexus_security::registry::DeviceRecord) -> DeviceSummary {
    DeviceSummary {
        id: record.info.id.to_string(),
        name: record.info.sanitized_name(),
        platform: record.info.platform.label().to_owned(),
        fingerprint: record.public_key.short_fingerprint(),
        paired_at_ms: record.paired_at.0,
        last_seen_ms: record.last_seen.map(|t| t.0),
        revoked: !record.is_active(),
        unattended_access: record.unattended_access,
        permissions: record
            .permissions
            .iter()
            .map(|p| p.name().to_owned())
            .collect(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn permission_profiles_map_to_the_expected_sets() {
        assert_eq!(
            PermissionSet::from(PermissionProfile::ViewOnly),
            PermissionSet::view_only()
        );
        assert_eq!(
            PermissionSet::from(PermissionProfile::Standard),
            PermissionSet::standard()
        );
        assert_eq!(
            PermissionSet::from(PermissionProfile::Full),
            PermissionSet::full()
        );
    }

    #[test]
    fn profiles_deserialize_from_what_the_ui_sends() {
        for (raw, expected) in [
            ("\"view_only\"", PermissionSet::view_only()),
            ("\"standard\"", PermissionSet::standard()),
            ("\"full\"", PermissionSet::full()),
        ] {
            let profile: PermissionProfile = serde_json::from_str(raw).expect(raw);
            assert_eq!(PermissionSet::from(profile), expected);
        }
        assert!(serde_json::from_str::<PermissionProfile>("\"root\"").is_err());
    }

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

        let shutdown = catalog
            .iter()
            .find(|entry| entry["name"] == "shutdown")
            .expect("apagar debe figurar");
        assert_eq!(shutdown["sensitive"], true);
        assert_eq!(shutdown["needs_confirmation"], true);

        let view = catalog
            .iter()
            .find(|entry| entry["name"] == "view_screen")
            .expect("ver pantalla debe figurar");
        assert_eq!(view["needs_confirmation"], false);
    }

    #[test]
    fn device_ids_are_validated_before_use() {
        assert!(parse_device_id("no-es-un-uuid").is_err());
        assert!(parse_device_id(&DeviceId::new().to_string()).is_ok());
    }

    #[test]
    fn the_summary_exposes_the_fingerprint_and_never_the_private_key() {
        use nexus_core::{DeviceInfo, DevicePlatform, DeviceRole};
        use nexus_security::DeviceIdentity;

        let identity = DeviceIdentity::generate(DeviceId::new());
        let secret_hex = hex_of(identity.export_secret().as_slice());

        let record = nexus_security::registry::DeviceRecord::new(
            DeviceInfo {
                id: identity.device_id(),
                display_name: "iPad".to_owned(),
                platform: DevicePlatform::IpadOs,
                role: DeviceRole::Controller,
                os_version: "18.1".to_owned(),
                app_version: "0.1.0".to_owned(),
            },
            identity.public_key(),
            PermissionSet::standard(),
            false,
            Timestamp(1),
        );

        let summary = to_summary(record);
        let json = serde_json::to_string(&summary).expect("serializa");
        assert!(
            !json.contains(&secret_hex),
            "la clave privada no debe salir a la interfaz"
        );
        assert!(json.contains(&identity.public_key().short_fingerprint()));
        assert_eq!(summary.platform, "iPad");
        assert!(summary.permissions.contains(&"control_pointer".to_owned()));
    }

    fn hex_of(bytes: &[u8]) -> String {
        use std::fmt::Write as _;
        bytes.iter().fold(String::new(), |mut out, b| {
            let _ = write!(out, "{b:02x}");
            out
        })
    }
}
