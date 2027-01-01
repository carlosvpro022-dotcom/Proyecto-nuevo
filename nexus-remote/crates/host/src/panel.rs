//! Lo que la ventana puede pedir, y lo que se le contesta.
//!
//! La ventana no decide nada: pide una de las cosas de [`PanelAsk`] y ensena la
//! respuesta. Da igual si el nucleo esta en su mismo proceso o es un servicio (ADR-0026);
//! las reglas son las mismas, y son las de [`HostService`].
//!
//! Las respuestas son estructuras propias y no los tipos internos: se decide a proposito
//! que se ensena. En particular, **nunca sale la clave privada del equipo**, solo su huella.

use std::path::PathBuf;
use std::sync::{Arc, Mutex, MutexGuard, PoisonError};
use std::time::Duration;

use nexus_core::{DeviceId, MonitorLayout, PermissionSet, SessionId, Timestamp};
use nexus_file_transfer::SharedRoot;
use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::cut::SessionCut;
use crate::desktop::Desktop;
use crate::door::SessionDoor;
use crate::error::{HostError, HostResult, UiError};
use crate::host::HostService;
use crate::runtime::{HostRuntime, RuntimeConfig};
use crate::supervisor::{self, RuntimeHandle, RuntimeStatus, StoreLookup, permission_names};

/// Lo mas que se retrasa el cierre por una sesion abierta.
const EXIT_LIMIT: Duration = Duration::from_secs(5);
/// Lo que se ensena del historial, de una vez.
const ROWS: u32 = 100;

/// Lo que se contesta a la ventana: lo que pidio, ya en JSON, o por que no.
pub type PanelAnswer = Result<Value, UiError>;

/// Todo lo que la ventana puede pedir. No hay nada mas.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(
    tag = "command",
    content = "args",
    rename_all = "snake_case",
    rename_all_fields = "camelCase",
    deny_unknown_fields
)]
pub enum PanelAsk {
    /// Quien es este equipo y como esta configurado: [`HostSummary`].
    HostSummary,
    /// Los dispositivos autorizados: [`DeviceSummary`].
    ListDevices,
    /// Abre un emparejamiento y da el enlace del QR: [`PairingView`].
    OpenPairing {
        /// Lo que podra hacer el dispositivo.
        profile: PermissionProfile,
        /// Si podra entrar sin que nadie acepte aqui.
        unattended_access: bool,
    },
    /// El emparejamiento abierto, si sigue vigente: [`PairingView`].
    CurrentPairing,
    /// Cierra el emparejamiento abierto.
    CancelPairing,
    /// Lo que espera a que alguien decida en este PC: [`PendingRequests`].
    PendingRequests,
    /// Autoriza al dispositivo cuya huella completa es esta.
    ApprovePairing {
        /// La huella que se comparo.
        fingerprint_full: String,
    },
    /// Rechaza al dispositivo que espera y cierra el emparejamiento.
    RefusePairing,
    /// Acepta o no la sesion que pide un dispositivo emparejado. Contesta `false` si ya
    /// no esperaba nadie.
    AnswerSession {
        /// La sesion.
        session_id: String,
        /// Si se acepta.
        accept: bool,
    },
    /// Quita el acceso a un dispositivo.
    RevokeDevice {
        /// El dispositivo.
        device_id: String,
    },
    /// Borra un dispositivo. Lo que hizo sigue en el historial.
    DeleteDevice {
        /// El dispositivo.
        device_id: String,
    },
    /// Cambia lo que puede hacer un dispositivo.
    SetDeviceProfile {
        /// El dispositivo.
        device_id: String,
        /// Lo que podra hacer.
        profile: PermissionProfile,
    },
    /// Guarda la direccion del servidor.
    SetSignalingUrl {
        /// La direccion.
        url: String,
    },
    /// Se conecta de verdad al servidor configurado y cuenta que paso.
    CheckSignaling {
        /// Hace falta una sola vez, la primera. No se guarda.
        enrollment_token: Option<String>,
    },
    /// Empieza a atender: un dispositivo emparejado puede abrir sesion.
    StartHost {
        /// Como en [`Self::CheckSignaling`].
        enrollment_token: Option<String>,
    },
    /// Deja de atender. Una sesion abierta se cierra con orden.
    StopHost,
    /// Si empieza a atender sola al arrancar.
    SetAttendOnOpen {
        /// Si o no.
        attend: bool,
    },
    /// Que esta haciendo: [`RuntimeStatus`].
    RuntimeStatus,
    /// Corta esa sesion. El equipo sigue atendiendo.
    CutSession {
        /// La sesion.
        session_id: String,
    },
    /// Las ultimas sesiones.
    SessionHistory,
    /// Los ultimos intentos que no salieron adelante.
    RefusedAttempts,
    /// Como se expone este equipo a la red: [`NetworkExposure`].
    NetworkExposure,
    /// Lo cambia. Solo hace falta con un puerto abierto en el router.
    SetNetworkExposure {
        /// Puerto UDP fijo, o 0.
        udp_port: u16,
        /// Direccion publica, si se declara.
        public_endpoint: Option<String>,
    },
    /// Las carpetas que se comparten: [`SharedFolder`].
    SharedFolders,
    /// Cambia la lista entera. Vacia, no se comparte nada.
    SetSharedFolders {
        /// La lista nueva.
        folders: Vec<SharedFolder>,
    },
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
    /// La clave publica entera: con ella lo reconoce el servidor de entrada.
    pub public_key: String,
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
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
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

/// Como se expone este equipo a la red.
#[derive(Debug, Serialize)]
pub struct NetworkExposure {
    /// Puerto UDP fijo, o 0 si lo elige el sistema.
    pub udp_port: u16,
    /// Direccion publica declarada, si la hay.
    pub public_endpoint: Option<String>,
}

/// Una carpeta compartida tal como la ve y la edita el panel.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SharedFolder {
    /// Nombre que vera quien se conecte.
    pub label: String,
    /// Ruta en este equipo.
    pub path: String,
    /// Si se permite escribir dentro, no solo leer.
    pub writable: bool,
}

impl From<SharedRoot> for SharedFolder {
    fn from(root: SharedRoot) -> Self {
        Self {
            label: root.label,
            path: root.path.to_string_lossy().into_owned(),
            writable: root.writable,
        }
    }
}

impl From<SharedFolder> for SharedRoot {
    fn from(folder: SharedFolder) -> Self {
        Self {
            label: folder.label,
            path: PathBuf::from(folder.path),
            writable: folder.writable,
        }
    }
}

impl PanelAsk {
    /// Si da acceso a alguien, lo amplia o cambia por donde se entra. Mirar, quitar y
    /// cortar no: eso tiene que poder hacerse siempre.
    ///
    /// Solo lo exige el servicio ([`crate::panel_link`]): en la aplicacion de siempre todo
    /// corre ya con la cuenta de la persona, y no habria a quien pedirselo.
    #[must_use]
    pub const fn needs_admin(&self) -> bool {
        // Sin `_`: quien anada una peticion tiene que decidirlo.
        match self {
            Self::OpenPairing { .. }
            | Self::ApprovePairing { .. }
            | Self::SetDeviceProfile { .. }
            | Self::SetSignalingUrl { .. }
            | Self::SetNetworkExposure { .. }
            | Self::SetSharedFolders { .. } => true,
            Self::HostSummary
            | Self::ListDevices
            | Self::CurrentPairing
            | Self::CancelPairing
            | Self::PendingRequests
            | Self::RefusePairing
            // Es aceptar por esta vez a un dispositivo ya autorizado.
            | Self::AnswerSession { .. }
            | Self::RevokeDevice { .. }
            | Self::DeleteDevice { .. }
            | Self::CheckSignaling { .. }
            // Vuelve a atender a los ya autorizados, y a nadie mas.
            | Self::StartHost { .. }
            | Self::StopHost
            | Self::SetAttendOnOpen { .. }
            | Self::RuntimeStatus
            | Self::CutSession { .. }
            | Self::SessionHistory
            | Self::RefusedAttempts
            | Self::NetworkExposure
            | Self::SharedFolders => false,
        }
    }
}

/// Si se comprueba aqui que una carpeta existe antes de compartirla.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Folders {
    /// Si: este proceso corre con la cuenta de la persona.
    Seen,
    /// No: es un servicio y no las ve. Las comprobo la ventana, y el agente vuelve a
    /// mirar cada ruta al usarla.
    Unseen,
}

/// El nucleo, tal como lo maneja la ventana.
pub struct Panel {
    host: Arc<Mutex<HostService>>,
    /// El bucle que atiende, si esta en marcha.
    runtime: Mutex<Option<RuntimeHandle>>,
    /// Las sesiones que esperan a que alguien las acepte aqui.
    door: SessionDoor,
    /// Con lo que se corta la sesion en curso.
    cut: SessionCut,
    desktop: Arc<dyn Desktop>,
    folders: Folders,
}

impl Panel {
    /// Sobre un equipo ya abierto y el escritorio que maneja.
    #[must_use]
    pub fn new(host: HostService, desktop: Arc<dyn Desktop>, folders: Folders) -> Self {
        Self {
            host: Arc::new(Mutex::new(host)),
            runtime: Mutex::new(None),
            door: SessionDoor::new(),
            cut: SessionCut::new(),
            desktop,
            folders,
        }
    }

    /// Hace lo que se pide. Hay que llamarlo dentro de `tokio`.
    ///
    /// # Errors
    ///
    /// Un codigo estable y un texto para la persona; los codigos son los de [`UiError`].
    pub async fn answer(&self, ask: PanelAsk) -> PanelAnswer {
        let now = Timestamp::now();
        match ask {
            PanelAsk::CheckSignaling { enrollment_token } => {
                json(&self.check_signaling(enrollment_token).await?)
            }
            PanelAsk::StartHost { enrollment_token } => json(&self.start(enrollment_token).await?),
            PanelAsk::StopHost => {
                // Al soltarlo, para.
                *lock(&self.runtime) = None;
                json(&RuntimeStatus::stopped())
            }
            PanelAsk::RuntimeStatus => json(
                &lock(&self.runtime)
                    .as_ref()
                    .map_or_else(RuntimeStatus::stopped, RuntimeHandle::status),
            ),
            PanelAsk::AnswerSession { session_id, accept } => {
                json(&self.door.answer(session(&session_id)?, accept, now))
            }
            PanelAsk::CutSession { session_id } => {
                // Que ya hubiera terminado no es un fallo: es lo que se queria.
                self.cut.cut(session(&session_id)?);
                json(&())
            }
            PanelAsk::PendingRequests => {
                let session = self.door.caller(now).map(|c| SessionRequestView {
                    session_id: c.session_id.to_string(),
                    name: c.name,
                    permissions: permission_names(&c.permissions),
                    expires_at_ms: c.expires_at.0,
                });
                json(&PendingRequests {
                    pairing: build_pairing_request(&mut lock(&self.host), now),
                    session,
                })
            }
            other => Ok(self.with_store(other, now)?),
        }
    }

    /// Lo que solo mira o cambia lo guardado.
    fn with_store(&self, ask: PanelAsk, now: Timestamp) -> HostResult<Value> {
        let host = &mut *lock(&self.host);
        match ask {
            PanelAsk::HostSummary => value(&build_host_summary(host)?),
            PanelAsk::ListDevices => {
                let devices = host.list_devices()?;
                value(&devices.iter().map(to_summary).collect::<Vec<_>>())
            }
            PanelAsk::OpenPairing {
                profile,
                unattended_access,
            } => {
                host.open_pairing(profile.into(), unattended_access, now)?;
                value(&build_pairing_view(host, now)?.ok_or(HostError::NoPairingOpen)?)
            }
            PanelAsk::CurrentPairing => value(&build_pairing_view(host, now)?),
            PanelAsk::CancelPairing => value(&host.cancel_pairing()),
            PanelAsk::ApprovePairing { fingerprint_full } => {
                value(&to_summary(&host.approve_pairing(&fingerprint_full, now)?))
            }
            PanelAsk::RefusePairing => value(&host.refuse_pairing()),
            PanelAsk::RevokeDevice { device_id } => {
                value(&host.revoke_device(parse_device_id(&device_id)?, now)?)
            }
            PanelAsk::DeleteDevice { device_id } => {
                value(&host.delete_device(parse_device_id(&device_id)?)?)
            }
            PanelAsk::SetDeviceProfile { device_id, profile } => {
                let id = parse_device_id(&device_id)?;
                value(&to_summary(
                    &host.set_device_permissions(id, profile.into())?,
                ))
            }
            PanelAsk::SetSignalingUrl { url } => value(&host.set_signaling_url(&url)?),
            PanelAsk::SetAttendOnOpen { attend } => value(&host.set_attend_on_open(attend)?),
            PanelAsk::SessionHistory => value(&host.store().list_sessions(ROWS)?),
            PanelAsk::RefusedAttempts => value(&host.store().list_refusals(ROWS)?),
            PanelAsk::NetworkExposure => {
                let (udp_port, public_endpoint) = host.network_exposure()?;
                value(&NetworkExposure {
                    udp_port,
                    public_endpoint,
                })
            }
            PanelAsk::SetNetworkExposure {
                udp_port,
                public_endpoint,
            } => value(&host.set_network_exposure(udp_port, public_endpoint.as_deref())?),
            PanelAsk::SharedFolders => {
                let roots = host.shared_roots()?;
                value(
                    &roots
                        .into_iter()
                        .map(SharedFolder::from)
                        .collect::<Vec<_>>(),
                )
            }
            PanelAsk::SetSharedFolders { folders } => {
                let roots: Vec<_> = folders.into_iter().map(SharedRoot::from).collect();
                if self.folders == Folders::Seen {
                    crate::host::check_folders(&roots)?;
                }
                value(&host.set_shared_roots(&roots)?)
            }
            // Las de arriba: necesitan algo mas que lo guardado.
            PanelAsk::PendingRequests
            | PanelAsk::AnswerSession { .. }
            | PanelAsk::CheckSignaling { .. }
            | PanelAsk::StartHost { .. }
            | PanelAsk::StopHost
            | PanelAsk::RuntimeStatus
            | PanelAsk::CutSession { .. } => unreachable!("se atiende en `answer`"),
        }
    }

    /// Empieza a atender si asi se dejo configurado.
    ///
    /// No falla: si no se puede, queda en el registro, y se arregla en la ventana.
    pub async fn attend_if_configured(&self) {
        let attend = lock(&self.host).attend_on_open();
        match attend {
            Ok(false) => {}
            Ok(true) => {
                if let Err(error) = self.start(None).await {
                    tracing::warn!(motivo = %error.message, "no se pudo empezar a atender");
                }
            }
            Err(error) => tracing::warn!(%error, "no se pudo leer la configuracion"),
        }
    }

    /// Deja de atender y espera un poco a que acabe la sesion en curso, porque el
    /// programa se cierra. Bloquea: no se llama desde una tarea.
    pub fn close(&self) {
        // Se saca del cerrojo: la espera no puede retenerlo.
        let running = lock(&self.runtime).take();
        if let Some(mut handle) = running
            && !handle.stop_and_wait(EXIT_LIMIT)
        {
            tracing::warn!("se cierra sin haber terminado la sesion en curso");
        }
    }

    /// Se autentica y se declara disponible, y cuenta lo que ocurrio. Un fallo de red no
    /// es un error: viene explicado dentro.
    async fn check_signaling(
        &self,
        enrollment_token: Option<String>,
    ) -> Result<crate::signaling::SignalingProbe, UiError> {
        let monitors = self.monitors().await.map_or(1, |layout| {
            u8::try_from(layout.0.len()).unwrap_or(u8::MAX).max(1)
        });
        // El cerrojo se suelta antes de tocar la red: retenerlo dejaria la ventana parada.
        let (url, device, capabilities, identity) = {
            let host = lock(&self.host);
            (
                server(&host)?,
                host.describe_self(),
                host.capabilities(),
                host.duplicate_identity()?,
            )
        };
        let token = enrollment_token.as_deref();
        Ok(crate::signaling::probe(&url, &device, &capabilities, &identity, token, monitors).await)
    }

    async fn start(&self, enrollment_token: Option<String>) -> Result<RuntimeStatus, UiError> {
        let monitors = self.monitors().await.unwrap_or_else(|| {
            tracing::warn!("todavia no se sabe que monitores hay; se miran en cada sesion");
            MonitorLayout(Vec::new())
        });

        let mut running = lock(&self.runtime);
        if running.as_ref().is_some_and(|h| h.status().running) {
            return Err(supervisor::already_running().into());
        }
        let (config, identity) = {
            let host = lock(&self.host);
            let (udp_port, public_endpoint) = host.network_exposure()?;
            let config = RuntimeConfig {
                url: server(&host)?,
                device: host.describe_self(),
                enrollment_token,
                monitors,
                udp_port,
                public_endpoint,
                shared_roots: host.shared_roots()?,
            };
            (config, host.duplicate_identity()?)
        };

        let (shutdown, status, handle) = supervisor::prepare();
        let (events, inbox) = tokio::sync::mpsc::channel(64);
        let lookup = Arc::new(StoreLookup::new(Arc::clone(&self.host)));
        let runtime = HostRuntime::new(
            config,
            identity,
            Arc::clone(&lookup) as _,
            Arc::clone(&self.desktop),
            events,
        )
        .with_pairing(lookup)
        .with_door(self.door.clone())
        .with_cut(self.cut.clone());

        tokio::spawn(supervisor::consume(inbox, status, Arc::clone(&self.host)));
        tokio::spawn(async move {
            runtime
                .run(async {
                    let _ = shutdown.await;
                })
                .await
        });

        let summary = handle.status();
        *running = Some(handle);
        Ok(summary)
    }

    /// Los monitores de ahora. Mirarlos puede tardar, y mas si estan en otro proceso.
    async fn monitors(&self) -> Option<MonitorLayout> {
        let desktop = Arc::clone(&self.desktop);
        tokio::task::spawn_blocking(move || desktop.monitors())
            .await
            .ok()
            .flatten()
    }
}

fn server(host: &HostService) -> HostResult<String> {
    host.signaling_url()?.ok_or_else(|| {
        HostError::InvalidInput(
            "falta configurar la direccion del servidor de senalizacion".to_owned(),
        )
    })
}

fn value<T: Serialize>(answer: &T) -> HostResult<Value> {
    serde_json::to_value(answer).map_err(|error| HostError::Protocol(error.to_string()))
}

fn json<T: Serialize>(answer: &T) -> PanelAnswer {
    Ok(value(answer)?)
}

/// Un cerrojo envenenado es que algo entro en panico antes. Se sigue: la ventana tiene
/// que responder, y nada de lo guardado queda a medias por eso.
fn lock<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(PoisonError::into_inner)
}

fn session(raw: &str) -> HostResult<SessionId> {
    raw.parse()
        .map_err(|_| HostError::InvalidInput("identificador de sesion no valido".to_owned()))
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
pub fn build_host_summary(host: &mut HostService) -> HostResult<HostSummary> {
    let status = crate::system::read_status();
    let devices = host.list_devices()?;
    let public_key = host.public_key();

    Ok(HostSummary {
        device_id: host.device_id().to_string(),
        fingerprint: public_key.short_fingerprint(),
        fingerprint_full: public_key.fingerprint(),
        public_key: public_key.to_hex(),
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
) -> HostResult<Option<PairingView>> {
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

fn parse_device_id(raw: &str) -> HostResult<DeviceId> {
    raw.parse::<DeviceId>().map_err(|_| {
        HostError::InvalidInput(format!("identificador de dispositivo invalido: {raw}"))
    })
}

/// Traduce un dispositivo del almacen a lo que ve el panel.
///
/// Expone la huella de la clave publica y nunca la clave privada, que el host
/// no entrega a nadie.
#[must_use]
pub fn to_summary(record: &nexus_security::registry::DeviceRecord) -> DeviceSummary {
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

    fn panel() -> Panel {
        let identity = nexus_security::DeviceIdentity::generate(DeviceId::new());
        Panel::new(
            HostService::open_ephemeral(identity).expect("host en memoria"),
            Arc::new(crate::desktop::LocalDesktop::default()),
            Folders::Seen,
        )
    }

    fn ask(raw: &str) -> PanelAsk {
        serde_json::from_str(raw).expect(raw)
    }

    #[test]
    fn what_the_window_sends_is_understood_and_survives_the_trip() {
        for raw in [
            r#"{"command":"host_summary"}"#,
            r#"{"command":"open_pairing","args":{"profile":"view_only","unattendedAccess":true}}"#,
            r#"{"command":"start_host","args":{"enrollmentToken":null}}"#,
            r#"{"command":"set_network_exposure","args":{"udpPort":51820,"publicEndpoint":"casa.es"}}"#,
            r#"{"command":"cut_session","args":{"sessionId":"x"}}"#,
        ] {
            assert_eq!(serde_json::to_string(&ask(raw)).unwrap(), raw);
        }
        for raw in [
            r#"{"command":"reboot"}"#,
            r#"{"command":"cut_session","args":{"sessionId":"x","otra":1}}"#,
            r#"{"command":"open_pairing","args":{"profile":"root","unattendedAccess":true}}"#,
        ] {
            assert!(serde_json::from_str::<PanelAsk>(raw).is_err(), "{raw}");
        }
    }

    #[tokio::test]
    async fn it_answers_and_explains_what_it_cannot_do() {
        let panel = panel();
        let summary = panel.answer(PanelAsk::HostSummary).await.unwrap();
        assert_eq!(summary["active_devices"], 0);
        let status = panel.answer(PanelAsk::RuntimeStatus).await.unwrap();
        assert_eq!(status["running"], false);

        // Sin servidor no se puede ni atender ni emparejar.
        for raw in [
            r#"{"command":"start_host","args":{"enrollmentToken":null}}"#,
            r#"{"command":"check_signaling","args":{"enrollmentToken":null}}"#,
            r#"{"command":"open_pairing","args":{"profile":"full","unattendedAccess":false}}"#,
            r#"{"command":"cut_session","args":{"sessionId":"no-es"}}"#,
            r#"{"command":"revoke_device","args":{"deviceId":"no-es"}}"#,
        ] {
            let error = panel.answer(ask(raw)).await.unwrap_err();
            assert_eq!(error.code, "invalid_input", "{raw}");
        }
    }

    #[tokio::test]
    async fn a_second_start_is_refused_and_it_can_be_stopped() {
        let panel = panel();
        let url = "ws://127.0.0.1:9/v1/signaling".to_owned();
        panel
            .answer(PanelAsk::SetSignalingUrl { url })
            .await
            .unwrap();
        let start = ask(r#"{"command":"start_host","args":{"enrollmentToken":null}}"#);
        assert_eq!(panel.answer(start.clone()).await.unwrap()["running"], true);
        assert!(panel.answer(start.clone()).await.is_err());
        panel.answer(PanelAsk::StopHost).await.unwrap();
        assert_eq!(panel.answer(start).await.unwrap()["running"], true);
    }

    #[tokio::test]
    async fn only_who_can_see_the_folders_checks_that_they_exist() {
        let mut panel = panel();
        let missing = std::env::temp_dir().join("nexus-no-existe");
        let ask = PanelAsk::SetSharedFolders {
            folders: vec![SharedFolder {
                label: "Prueba".to_owned(),
                path: missing.to_string_lossy().into_owned(),
                writable: false,
            }],
        };
        assert!(panel.answer(ask.clone()).await.is_err());
        panel.folders = Folders::Unseen;
        panel.answer(ask).await.unwrap();
        // Lo que no depende de verla se mira siempre.
        let whole = ask_for("relativa/carpeta");
        assert!(panel.answer(whole).await.is_err());
        let saved = panel.answer(PanelAsk::SharedFolders).await.unwrap();
        assert_eq!(saved.as_array().unwrap().len(), 1);
    }

    fn ask_for(path: &str) -> PanelAsk {
        PanelAsk::SetSharedFolders {
            folders: vec![SharedFolder {
                label: "Prueba".to_owned(),
                path: path.to_owned(),
                writable: false,
            }],
        }
    }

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

        let summary = to_summary(&record);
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
