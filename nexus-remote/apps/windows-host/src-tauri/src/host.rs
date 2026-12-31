//! Servicio del host: lo que la interfaz puede pedir y el host sabe hacer.
//!
//! Reune la identidad, el almacen local y el flujo de emparejamiento en un solo
//! objeto con estado. La interfaz no habla nunca directamente con `SQLite` ni con
//! la capa de criptografia: pasa por aqui, y aqui se aplican las reglas.
//!
//! # Lo que ya funciona
//!
//! - Identidad del host persistente entre arranques.
//! - Emparejamiento: una persona abre la ventana, el dispositivo pide permiso y
//!   ella lo aprueba comparando la huella de su clave en las dos pantallas.
//! - Lista de dispositivos autorizados, con revocacion y borrado.
//! - Autenticacion de un dispositivo ya emparejado contra el almacen `SQLite`.
//! - Informacion real del equipo.

use std::path::Path;
use std::time::Duration;

use nexus_core::protocol::signaling::{Guest, GuestList, PairingOutcome};
use nexus_core::{
    Capability, CapabilitySet, DeviceId, DeviceInfo, DevicePlatform, DeviceRole, PairingId,
    PermissionSet, Timestamp,
};
use nexus_security::DeviceIdentity;
use nexus_security::identity::DevicePublicKey;
use nexus_security::pairing::{DEFAULT_PAIRING_TTL, PairingInvite, PairingWindow};
use nexus_security::registry::DeviceRecord;
use tokio::sync::{oneshot, watch};

use crate::error::{HostError, HostResult};
use crate::store::Store;

/// Si la aplicacion empieza a atender sola al abrirse.
pub const SETTING_ATTEND_ON_OPEN: &str = "attend_on_open";

/// Clave del ajuste que guarda la URL del servidor de senalizacion.
pub const SETTING_SIGNALING_URL: &str = "signaling_url";

/// Puerto UDP fijo para la conexion cifrada, o `0` para que lo elija el sistema.
pub const SETTING_UDP_PORT: &str = "udp_port";

/// Direccion publica que anunciar: una IP o el nombre de un DNS dinamico.
pub const SETTING_PUBLIC_ENDPOINT: &str = "public_endpoint";

/// Carpetas que el host comparte, guardadas como JSON.
pub const SETTING_SHARED_ROOTS: &str = "shared_roots";

/// Carpetas compartidas que se admiten como maximo.
///
/// No es un limite tecnico: es para que la lista siga siendo algo que una
/// persona pueda leer de un vistazo y saber que esta exponiendo.
pub const MAX_SHARED_ROOTS: usize = 8;

/// La ventana de emparejamiento abierta y quien este llamando.
#[derive(Debug)]
struct OpenPairing {
    window: PairingWindow,
    /// Solo uno a la vez: con varios en pantalla seria facil aprobar al que no
    /// es.
    candidate: Option<Candidate>,
}

/// Un dispositivo que pide permiso y espera respuesta.
#[derive(Debug)]
struct Candidate {
    info: DeviceInfo,
    public_key: DevicePublicKey,
    answer: oneshot::Sender<PairingOutcome>,
}

impl Candidate {
    /// Si al otro lado queda alguien esperando la respuesta.
    fn is_waiting(&self) -> bool {
        !self.answer.is_closed()
    }

    fn reply(self, outcome: PairingOutcome) {
        // Si ya no espera nadie, da igual: al volver a pedirlo se le contesta.
        let _ = self.answer.send(outcome);
    }
}

/// Lo que se ensena de un dispositivo que pide permiso.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PairingRequest {
    /// Datos que declara el dispositivo. No son de confianza.
    pub info: DeviceInfo,
    /// Huella corta: la que se compara a ojo.
    pub fingerprint: String,
    /// Huella completa: con la que se aprueba.
    pub fingerprint_full: String,
}

/// Que contestar a un dispositivo que pide emparejarse.
#[derive(Debug)]
pub enum PairingAnswer {
    /// Ya se sabe.
    Now(PairingOutcome),
    /// Lo tiene que decidir una persona.
    Ask {
        /// Por donde llegara la respuesta. Si se cierra sin ninguna, otra
        /// peticion del mismo dispositivo ocupo su sitio.
        answer: oneshot::Receiver<PairingOutcome>,
        /// Cuanto esperarla: lo que le queda abierta a la ventana.
        wait: Duration,
    },
}

impl PairingAnswer {
    fn refuse(reason: &str) -> Self {
        Self::Now(PairingOutcome::Refused {
            reason: reason.to_owned(),
        })
    }
}

/// Resultado de comprobar una capacidad del motor.
#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize)]
pub struct EngineCheck {
    /// Si la capacidad funciona en este equipo.
    pub working: bool,
    /// Explicacion legible: que se detecto, o por que no funciona.
    pub detail: String,
}

impl EngineCheck {
    fn working(detail: impl Into<String>) -> Self {
        Self {
            working: true,
            detail: detail.into(),
        }
    }

    fn failed(detail: impl Into<String>) -> Self {
        Self {
            working: false,
            detail: detail.into(),
        }
    }
}

/// Estado del motor de escritorio remoto en este equipo.
#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize)]
pub struct EngineStatus {
    /// Captura de pantalla.
    pub capture: EngineCheck,
    /// Inyeccion de raton y teclado.
    pub input: EngineCheck,
    /// Portapapeles del sistema.
    pub clipboard: EngineCheck,
    /// Si esta cuenta podria apagar el equipo.
    pub power: EngineCheck,
}

impl EngineStatus {
    /// Indica si el equipo puede sostener una sesion remota completa.
    ///
    /// Solo cuentan la captura y la entrada: sin ellas no hay escritorio
    /// remoto. El portapapeles y el apagado son funciones sueltas, y que
    /// falten no impide usar el equipo en remoto.
    #[must_use]
    pub const fn is_ready(&self) -> bool {
        self.capture.working && self.input.working
    }
}

/// Servicio del host.
pub struct HostService {
    identity: DeviceIdentity,
    key_state: crate::identity::KeyState,
    store: Store,
    pairing: Option<OpenPairing>,
    /// Sube cada vez que cambia algo del registro de dispositivos.
    changes: watch::Sender<u64>,
}

impl HostService {
    /// Arranca el servicio sobre un directorio de datos.
    ///
    /// # Errors
    ///
    /// [`HostError::Io`] si el directorio no es utilizable,
    /// [`HostError::Database`] si la base de datos no se puede abrir.
    pub fn open(data_dir: &Path) -> HostResult<Self> {
        let vault = nexus_keyvault::default_vault();
        let cargada = crate::identity::load_or_create_with(data_dir, vault.as_ref())?;
        if !cargada.key.protected {
            tracing::warn!(
                motivo = %cargada.key.detail,
                "la clave privada del host no esta cifrada en disco"
            );
        }
        let store = Store::open(&data_dir.join("nexus-host.db"))?;
        let interrumpidas = store.close_interrupted_sessions(Timestamp::now())?;
        if interrumpidas > 0 {
            tracing::warn!(
                interrumpidas,
                "la aplicacion se cerro con una sesion en marcha"
            );
        }
        Ok(Self {
            identity: cargada.identity,
            key_state: cargada.key,
            store,
            pairing: None,
            changes: watch::Sender::new(0),
        })
    }

    /// Como esta protegida la clave privada de este host en disco.
    #[must_use]
    pub const fn key_state(&self) -> &crate::identity::KeyState {
        &self.key_state
    }

    /// Arranca el servicio con todo en memoria. Para pruebas.
    ///
    /// # Errors
    ///
    /// [`HostError::Database`] si la base en memoria no se puede crear.
    pub fn open_ephemeral(identity: DeviceIdentity) -> HostResult<Self> {
        Ok(Self {
            identity,
            // Un host en memoria no tiene clave en disco que proteger. Se dice
            // asi en lugar de afirmar que esta cifrada.
            key_state: crate::identity::KeyState {
                protected: false,
                vault: "en-memoria",
                migrated: false,
                detail: "este host no guarda la clave en disco".to_owned(),
            },
            store: Store::open_in_memory()?,
            pairing: None,
            changes: watch::Sender::new(0),
        })
    }

    /// Identificador del host.
    #[must_use]
    pub const fn device_id(&self) -> DeviceId {
        self.identity.device_id()
    }

    /// Clave publica del host.
    #[must_use]
    pub fn public_key(&self) -> DevicePublicKey {
        self.identity.public_key()
    }

    /// Acceso de lectura al almacen.
    #[must_use]
    pub const fn store(&self) -> &Store {
        &self.store
    }

    /// Datos que el host declara sobre si mismo.
    #[must_use]
    pub fn describe_self(&self) -> DeviceInfo {
        let status = crate::system::read_status();
        DeviceInfo {
            id: self.identity.device_id(),
            display_name: status.hostname,
            platform: host_platform(),
            role: DeviceRole::Host,
            os_version: status.os_description,
            app_version: env!("CARGO_PKG_VERSION").to_owned(),
        }
    }

    /// Abre la ventana de emparejamiento.
    ///
    /// Si ya habia una abierta, se cancela: no puede haber dos a la vez, porque
    /// no quedaria claro con que permisos se esta aprobando.
    ///
    /// # Errors
    ///
    /// - [`HostError::InvalidInput`] si no hay servidor configurado: sin el no
    ///   hay por donde pedir permiso, ni pagina a la que mandar el enlace.
    /// - [`HostError::Database`] si la lectura falla.
    pub fn open_pairing(
        &mut self,
        permissions: PermissionSet,
        unattended_access: bool,
        now: Timestamp,
    ) -> HostResult<PairingWindow> {
        if self.signaling_url()?.is_none() {
            return Err(HostError::InvalidInput(
                "configure primero la direccion de su servidor: el dispositivo pide \
                 permiso a traves de el"
                    .to_owned(),
            ));
        }
        self.cancel_pairing();

        let window = PairingWindow::open(
            self.identity.device_id(),
            permissions,
            unattended_access,
            DEFAULT_PAIRING_TTL,
            now,
        );
        self.pairing = Some(OpenPairing {
            window: window.clone(),
            candidate: None,
        });
        self.registry_changed();
        tracing::info!(pairing_id = %window.id, "emparejamiento abierto");
        Ok(window)
    }

    /// Ventana de emparejamiento, si la hay y sigue abierta.
    pub fn current_pairing(&mut self, now: Timestamp) -> Option<&PairingWindow> {
        if self
            .pairing
            .as_ref()
            .is_some_and(|open| !open.window.is_open_at(now))
        {
            self.close_pairing("se agoto el tiempo para emparejar");
        }
        self.pairing.as_ref().map(|open| &open.window)
    }

    /// Enlace que va en el QR.
    ///
    /// # Errors
    ///
    /// [`HostError::NoPairingOpen`] si no hay emparejamiento vigente.
    pub fn pairing_link(&mut self, now: Timestamp) -> HostResult<String> {
        let window = self
            .current_pairing(now)
            .cloned()
            .ok_or(HostError::NoPairingOpen)?;
        PairingInvite {
            signaling_url: self.url_for_devices()?,
            host_id: window.host_id,
            pairing_id: window.id,
            host_public_key: self.identity.public_key(),
        }
        .link()
        .ok_or_else(|| {
            HostError::InvalidInput("la direccion del servidor no es utilizable".to_owned())
        })
    }

    /// La direccion del servidor tal como la ve un dispositivo.
    ///
    /// Con el servidor en este mismo PC no es la que usa el host. El host le
    /// habla por dentro, porque muchos routers no dejan que un equipo se llame a
    /// si mismo por su direccion publica; el dispositivo entra por el nombre
    /// publico, donde Caddy pone el TLS.
    fn url_for_devices(&self) -> HostResult<String> {
        let url = self.signaling_url()?.unwrap_or_default();
        let (_, public) = self.network_exposure()?;
        match public {
            Some(name) if url.starts_with("ws://") => {
                if name.parse::<std::net::IpAddr>().is_ok() {
                    return Err(HostError::InvalidInput(
                        "la direccion publica tiene que ser un nombre, como \
                         micasa.duckdns.org: el telefono no acepta una pagina segura en una IP"
                            .to_owned(),
                    ));
                }
                Ok(format!("wss://{name}/v1/signaling"))
            }
            _ => Ok(url),
        }
    }

    /// Cancela el emparejamiento abierto. Devuelve `true` si habia uno.
    pub fn cancel_pairing(&mut self) -> bool {
        self.close_pairing("el emparejamiento se cancelo en el PC")
    }

    fn close_pairing(&mut self, reason: &str) -> bool {
        let Some(open) = self.pairing.take() else {
            return false;
        };
        tracing::info!(pairing_id = %open.window.id, motivo = reason, "emparejamiento cerrado");
        self.registry_changed();
        if let Some(candidate) = open.candidate {
            candidate.reply(PairingOutcome::Refused {
                reason: reason.to_owned(),
            });
        }
        true
    }

    /// Un dispositivo pide permiso para emparejarse.
    ///
    /// No autoriza a nadie: como mucho, lo pone en pantalla. La unica excepcion
    /// es un dispositivo que **ya** esta autorizado con esa misma clave, al que
    /// se le repite que si: es lo que pasa cuando la respuesta se perdio por un
    /// corte.
    pub fn request_pairing(
        &mut self,
        pairing_id: PairingId,
        info: DeviceInfo,
        public_key_hex: &str,
        now: Timestamp,
    ) -> PairingAnswer {
        const CERRADO: &str = "este equipo no esta esperando a ningun dispositivo nuevo";

        let Ok(public_key) = DevicePublicKey::from_hex(public_key_hex) else {
            return PairingAnswer::refuse("la clave del dispositivo no es utilizable");
        };
        if info.role != DeviceRole::Controller {
            return PairingAnswer::refuse("solo se emparejan dispositivos de control");
        }

        let existente = match self.store.load_device(info.id) {
            Ok(existente) => existente,
            Err(error) => {
                tracing::error!(%error, "no se pudo leer el registro de dispositivos");
                return PairingAnswer::refuse("este equipo no pudo leer su registro");
            }
        };
        let misma_clave = existente
            .as_ref()
            .is_some_and(|record| record.public_key == public_key);
        if let Some(record) = &existente
            && misma_clave
            && record.is_active()
            && self.current_pairing(now).is_none_or(|w| w.id != pairing_id)
        {
            return PairingAnswer::Now(PairingOutcome::Approved {
                permissions: record.permissions.clone(),
            });
        }

        if self.current_pairing(now).is_none_or(|w| w.id != pairing_id) {
            return PairingAnswer::refuse(CERRADO);
        }
        if existente.is_some() && !misma_clave {
            // El mismo identificador con otra clave: o alguien se hace pasar por
            // un dispositivo ya conocido, o este perdio su clave. No se
            // sobrescribe; quien este delante puede borrarlo y repetir.
            tracing::warn!(device_id = %info.id, "identificador conocido con otra clave");
            return PairingAnswer::refuse(
                "este equipo ya conoce ese dispositivo con otra clave; borrelo primero de la lista",
            );
        }

        let Some(open) = self.pairing.as_mut() else {
            return PairingAnswer::refuse(CERRADO);
        };
        if let Some(actual) = &open.candidate
            && actual.is_waiting()
            && (actual.info.id != info.id || actual.public_key != public_key)
        {
            return PairingAnswer::refuse("ya hay otro dispositivo esperando respuesta");
        }

        let (answer, ticket) = oneshot::channel();
        open.candidate = Some(Candidate {
            info,
            public_key,
            answer,
        });
        PairingAnswer::Ask {
            answer: ticket,
            wait: open.window.remaining(now),
        }
    }

    /// El dispositivo que espera respuesta, si lo hay.
    pub fn pending_pairing(&mut self, now: Timestamp) -> Option<PairingRequest> {
        self.current_pairing(now)?;
        let candidate = self.pairing.as_ref()?.candidate.as_ref()?;
        candidate.is_waiting().then(|| PairingRequest {
            info: candidate.info.clone(),
            fingerprint: candidate.public_key.short_fingerprint(),
            fingerprint_full: candidate.public_key.fingerprint(),
        })
    }

    /// Una persona confirma que las huellas coinciden: se autoriza.
    ///
    /// Se aprueba **la huella que estaba en pantalla** y no "lo que haya
    /// pendiente": si entre mirar y pulsar la peticion hubiera cambiado por
    /// otra, no se autoriza a quien nadie ha comprobado.
    ///
    /// # Errors
    ///
    /// - [`HostError::NoPairingOpen`] si la ventana se cerro.
    /// - [`HostError::PairingChanged`] si ya no espera ese dispositivo.
    /// - [`HostError::Database`] si no se puede guardar.
    pub fn approve_pairing(
        &mut self,
        fingerprint_full: &str,
        now: Timestamp,
    ) -> HostResult<DeviceRecord> {
        self.current_pairing(now).ok_or(HostError::NoPairingOpen)?;
        let open = self.pairing.as_mut().ok_or(HostError::NoPairingOpen)?;
        let candidate = open
            .candidate
            .take_if(|c| c.is_waiting() && c.public_key.fingerprint() == fingerprint_full)
            .ok_or(HostError::PairingChanged)?;

        let record = DeviceRecord::new(
            candidate.info.clone(),
            candidate.public_key.clone(),
            open.window.permissions.clone(),
            open.window.unattended_access,
            now,
        );
        let device_id = record.info.id;
        if let Err(error) = self.store.save_device(device_id, &record) {
            // Sigue en pantalla: la persona puede volver a intentarlo.
            open.candidate = Some(candidate);
            return Err(error);
        }
        self.pairing = None;
        self.registry_changed();
        candidate.reply(PairingOutcome::Approved {
            permissions: record.permissions.clone(),
        });

        tracing::info!(
            %device_id,
            fingerprint = %record.public_key.short_fingerprint(),
            "dispositivo emparejado"
        );
        Ok(record)
    }

    /// Una persona dice que las huellas no coinciden, o que no lo conoce.
    ///
    /// Cierra tambien la ventana: si las huellas no cuadran, alguien se ha
    /// puesto en medio, y seguir admitiendo peticiones seria darle otra
    /// oportunidad.
    pub fn refuse_pairing(&mut self) -> bool {
        self.close_pairing("en el PC no se autorizo este dispositivo")
    }

    /// A quien conoce este equipo, para decirselo al servidor.
    ///
    /// Los revocados van tambien, a proposito: siguen sin poder entrar, pero si
    /// alguien lo intenta con un telefono robado tiene que quedar en el
    /// historial, y para eso el intento tiene que llegar hasta aqui.
    ///
    /// # Errors
    ///
    /// [`HostError::Database`] si la lectura falla.
    pub fn guest_list(&self) -> HostResult<GuestList> {
        Ok(GuestList {
            devices: self
                .list_devices()?
                .into_iter()
                .map(|record| Guest {
                    device_id: record.info.id,
                    key_fingerprint: record.public_key.fingerprint(),
                })
                .collect(),
            pairing: self.pairing.as_ref().map(|open| open.window.id),
        })
    }

    /// Avisa cada vez que cambia el registro de dispositivos o el
    /// emparejamiento abierto.
    ///
    /// Es lo que permite que una revocacion corte la sesion que ya estaba
    /// abierta, y no solo la siguiente.
    #[must_use]
    pub fn changes(&self) -> watch::Receiver<u64> {
        self.changes.subscribe()
    }

    fn registry_changed(&self) {
        self.changes.send_modify(|n| *n = n.wrapping_add(1));
    }

    /// Lista los dispositivos autorizados.
    ///
    /// # Errors
    ///
    /// [`HostError::Database`] si la lectura falla.
    pub fn list_devices(&self) -> HostResult<Vec<DeviceRecord>> {
        Ok(self
            .store
            .list_devices()?
            .into_iter()
            .map(|(_, record)| record)
            .collect())
    }

    /// Revoca un dispositivo y corta la sesion que tenga abierta.
    ///
    /// # Errors
    ///
    /// [`HostError::UnknownDevice`] si no existe.
    pub fn revoke_device(&mut self, device_id: DeviceId, now: Timestamp) -> HostResult<()> {
        if self.store.load_device(device_id)?.is_none() {
            return Err(HostError::UnknownDevice {
                id: device_id.to_string(),
            });
        }
        if self.store.revoke_device(device_id, now)? {
            tracing::warn!(%device_id, "dispositivo revocado");
            self.registry_changed();
        }
        Ok(())
    }

    /// Borra un dispositivo. Lo que hizo sigue en el historial.
    ///
    /// # Errors
    ///
    /// [`HostError::UnknownDevice`] si no existe.
    pub fn delete_device(&mut self, device_id: DeviceId) -> HostResult<()> {
        if self.store.delete_device(device_id)? {
            tracing::warn!(%device_id, "dispositivo borrado");
            self.registry_changed();
            Ok(())
        } else {
            Err(HostError::UnknownDevice {
                id: device_id.to_string(),
            })
        }
    }

    /// Cambia los permisos de un dispositivo, tambien en la sesion que tenga
    /// abierta.
    ///
    /// # Errors
    ///
    /// [`HostError::UnknownDevice`] si no existe.
    pub fn set_device_permissions(
        &mut self,
        device_id: DeviceId,
        permissions: PermissionSet,
    ) -> HostResult<DeviceRecord> {
        let mut record =
            self.store
                .load_device(device_id)?
                .ok_or_else(|| HostError::UnknownDevice {
                    id: device_id.to_string(),
                })?;
        record.permissions = permissions;
        self.store.save_device(device_id, &record)?;
        self.registry_changed();
        Ok(record)
    }

    /// Guarda la URL del servidor de senalizacion.
    ///
    /// # Errors
    ///
    /// [`HostError::InvalidInput`] si la conexion no iria cifrada, y
    /// [`HostError::Database`] si la escritura falla.
    pub fn set_signaling_url(&self, url: &str) -> HostResult<()> {
        let trimmed = url.trim();
        // Se exige `wss://`: senalizacion en claro expondria los
        // identificadores de los dispositivos y los candidatos ICE. La unica
        // excepcion es un servidor en esta misma maquina, y es la misma regla
        // que aplica despues quien conecta.
        nexus_transport::client::check_transport_security(trimmed).map_err(|_| {
            HostError::InvalidInput(
                "la URL de senalizacion debe empezar por wss:// (TLS obligatorio)".to_owned(),
            )
        })?;
        self.store.set_setting(SETTING_SIGNALING_URL, trimmed)
    }

    /// Decide si la aplicacion empieza a atender sola al abrirse.
    ///
    /// Viene apagado: que el equipo quede localizable sin que nadie pulse nada
    /// tiene que ser una decision. No cambia quien puede entrar ni si hay que
    /// aceptar la sesion.
    ///
    /// # Errors
    ///
    /// [`HostError::Database`] si la escritura falla.
    pub fn set_attend_on_open(&self, attend: bool) -> HostResult<()> {
        self.store
            .set_setting(SETTING_ATTEND_ON_OPEN, if attend { "si" } else { "no" })
    }

    /// Si la aplicacion empieza a atender sola al abrirse.
    ///
    /// # Errors
    ///
    /// [`HostError::Database`] si la lectura falla.
    pub fn attend_on_open(&self) -> HostResult<bool> {
        Ok(self.store.get_setting(SETTING_ATTEND_ON_OPEN)?.as_deref() == Some("si"))
    }

    /// Guarda como se expone este equipo a la red.
    ///
    /// Hace falta cuando el servidor esta en este mismo PC y se alcanza desde
    /// fuera abriendo un puerto en el router: ahi el puerto no puede ser al
    /// azar y la direccion que el equipo ve de si mismo es privada.
    ///
    /// `public_endpoint` admite una IP o un nombre de dominio. Lo segundo es
    /// lo normal en una casa, donde la IP cambia y el nombre de un DNS
    /// dinamico no.
    ///
    /// # Errors
    ///
    /// - [`HostError::InvalidInput`] si el puerto esta reservado al sistema.
    /// - [`HostError::Database`] si la escritura falla.
    pub fn set_network_exposure(
        &self,
        udp_port: u16,
        public_endpoint: Option<&str>,
    ) -> HostResult<()> {
        // Por debajo de 1024 hacen falta permisos de administrador en la
        // mayoria de sistemas, y no hay motivo para pedirlos.
        if udp_port != 0 && udp_port < 1024 {
            return Err(HostError::InvalidInput(
                "el puerto debe ser 0 (automatico) o estar entre 1024 y 65535".to_owned(),
            ));
        }

        self.store
            .set_setting(SETTING_UDP_PORT, &udp_port.to_string())?;

        let endpoint = public_endpoint.map(str::trim).unwrap_or_default();
        self.store.set_setting(SETTING_PUBLIC_ENDPOINT, endpoint)
    }

    /// Como se expone este equipo a la red.
    ///
    /// # Errors
    ///
    /// [`HostError::Database`] si la lectura falla.
    pub fn network_exposure(&self) -> HostResult<(u16, Option<String>)> {
        let puerto = self
            .store
            .get_setting(SETTING_UDP_PORT)?
            .and_then(|valor| valor.parse::<u16>().ok())
            .unwrap_or(0);

        let endpoint = self
            .store
            .get_setting(SETTING_PUBLIC_ENDPOINT)?
            .filter(|valor| !valor.trim().is_empty());

        Ok((puerto, endpoint))
    }

    /// Declara las carpetas que este equipo comparte.
    ///
    /// Reemplaza la lista entera. Guardar una lista vacia deja el equipo sin
    /// compartir nada, que es el estado por omision.
    ///
    /// Se comprueba cada carpeta antes de guardarla, porque un error aqui se
    /// paga exponiendo algo que no se queria:
    ///
    /// - La ruta tiene que ser absoluta. Una relativa dependeria de desde donde
    ///   se arranco el programa.
    /// - Tiene que existir y ser una carpeta.
    /// - No puede ser la raiz de un disco. Compartir `C:\` entero anula el
    ///   sentido de tener una lista, y nadie lo elige a proposito.
    /// - La etiqueta no puede estar vacia: es lo que la persona vera y
    ///   reconocera en el explorador remoto.
    ///
    /// # Errors
    ///
    /// - [`HostError::InvalidInput`] si alguna carpeta no cumple lo anterior o
    ///   si hay mas de [`MAX_SHARED_ROOTS`].
    /// - [`HostError::Database`] si no se puede guardar.
    pub fn set_shared_roots(&self, roots: &[nexus_file_transfer::SharedRoot]) -> HostResult<()> {
        if roots.len() > MAX_SHARED_ROOTS {
            return Err(HostError::InvalidInput(format!(
                "no se pueden compartir mas de {MAX_SHARED_ROOTS} carpetas"
            )));
        }

        let mut limpias = Vec::with_capacity(roots.len());
        for root in roots {
            let etiqueta = nexus_core::text::sanitize_line(&root.label, 64, "");
            if etiqueta.is_empty() {
                return Err(HostError::InvalidInput(
                    "cada carpeta compartida necesita un nombre".to_owned(),
                ));
            }
            if !root.path.is_absolute() {
                return Err(HostError::InvalidInput(format!(
                    "la ruta de «{etiqueta}» tiene que ser absoluta"
                )));
            }
            let metadata = std::fs::metadata(&root.path).map_err(|error| {
                HostError::InvalidInput(format!(
                    "la carpeta de «{etiqueta}» no se puede leer: {error}"
                ))
            })?;
            if !metadata.is_dir() {
                return Err(HostError::InvalidInput(format!(
                    "«{etiqueta}» no es una carpeta"
                )));
            }
            if root.path.parent().is_none() {
                return Err(HostError::InvalidInput(
                    "no se puede compartir la raiz de un disco: elige una carpeta concreta"
                        .to_owned(),
                ));
            }

            limpias.push(nexus_file_transfer::SharedRoot {
                label: etiqueta,
                path: root.path.clone(),
                writable: root.writable,
            });
        }

        let json = serde_json::to_string(&limpias)
            .map_err(|error| HostError::InvalidInput(error.to_string()))?;
        self.store.set_setting(SETTING_SHARED_ROOTS, &json)?;
        // Quitar una carpeta tiene que valer tambien para la sesion que la este usando.
        self.registry_changed();
        Ok(())
    }

    /// Carpetas que este equipo comparte.
    ///
    /// Devuelve una lista vacia cuando no hay nada configurado, y tambien
    /// cuando lo guardado no se puede interpretar: ante la duda, no se comparte
    /// nada. Un ajuste corrupto no debe poder abrir el disco.
    ///
    /// # Errors
    ///
    /// [`HostError::Database`] si la lectura falla.
    pub fn shared_roots(&self) -> HostResult<Vec<nexus_file_transfer::SharedRoot>> {
        let Some(json) = self.store.get_setting(SETTING_SHARED_ROOTS)? else {
            return Ok(Vec::new());
        };
        match serde_json::from_str(&json) {
            Ok(roots) => Ok(roots),
            Err(error) => {
                tracing::warn!(
                    %error,
                    "el ajuste de carpetas compartidas no se pudo interpretar; no se comparte nada"
                );
                Ok(Vec::new())
            }
        }
    }

    /// URL del servidor de senalizacion, si esta configurada.
    ///
    /// # Errors
    ///
    /// [`HostError::Database`] si la lectura falla.
    pub fn signaling_url(&self) -> HostResult<Option<String>> {
        self.store.get_setting(SETTING_SIGNALING_URL)
    }

    /// Capacidades que este host puede ofrecer de verdad hoy.
    ///
    /// No se anuncia lo que no esta implementado: si el host dijese que sabe
    /// transmitir audio, el controlador lo ofreceria en su interfaz y luego no
    /// funcionaria. Se van anadiendo a medida que se implementan.
    #[must_use]
    pub fn capabilities(&self) -> CapabilitySet {
        let mut set = CapabilitySet::empty();
        set.insert(Capability::ScreenStream);
        set.insert(Capability::MultiMonitor);
        set.insert(Capability::RemoteInput);
        set.insert(Capability::TouchGestures);
        set
    }

    /// Copia de la identidad criptografica del host.
    ///
    /// Existe porque una tarea de red no puede retener el cerrojo del servicio
    /// mientras espera: el panel se quedaria bloqueado. La clave privada no
    /// sale del proceso; es la misma que ya estaba en memoria.
    ///
    /// # Errors
    ///
    /// [`HostError::Security`] si la clave guardada no se puede reconstruir.
    pub fn duplicate_identity(&self) -> HostResult<DeviceIdentity> {
        Ok(DeviceIdentity::from_secret_bytes(
            self.identity.device_id(),
            self.identity.export_secret().as_slice(),
        )?)
    }

    /// Enumera los monitores del host.
    ///
    /// En Windows consulta el sistema de verdad. En cualquier otra plataforma
    /// devuelve [`CaptureError::UnsupportedPlatform`](nexus_capture::CaptureError::UnsupportedPlatform),
    /// que la interfaz muestra como tal en lugar de una lista vacia.
    ///
    /// # Errors
    ///
    /// [`HostError::Capture`] si la plataforma no tiene backend o si la
    /// enumeracion falla.
    pub fn list_monitors(&self) -> HostResult<nexus_core::MonitorLayout> {
        Ok(nexus_capture::enumerate_monitors()?)
    }

    /// Comprueba si este host puede capturar la pantalla e inyectar entrada.
    ///
    /// Devuelve lo que ocurre **de verdad al intentarlo**, no una suposicion a
    /// partir del sistema operativo: en Windows, un equipo demasiado antiguo o
    /// sin Direct3D fallaria aqui, y conviene que la persona lo vea en el
    /// panel antes de intentar una sesion.
    #[must_use]
    pub fn engine_status(&self) -> EngineStatus {
        let capture = match nexus_capture::enumerate_monitors() {
            Ok(layout) if layout.is_empty() => {
                EngineCheck::failed("el sistema no reporto ninguna pantalla")
            }
            Ok(layout) => {
                EngineCheck::working(format!("{} pantalla(s) detectada(s)", layout.len()))
            }
            Err(error) => EngineCheck::failed(error.to_string()),
        };

        let input = match nexus_input::default_injector() {
            Ok(injector) => {
                let name = injector.name();
                if name == "unsupported" {
                    EngineCheck::failed(format!(
                        "sin backend de inyeccion en {}",
                        std::env::consts::OS
                    ))
                } else {
                    EngineCheck::working(format!("backend {name} listo"))
                }
            }
            Err(error) => EngineCheck::failed(error.to_string()),
        };

        // Se comprueba **sin abrir el portapapeles y sin leer su contenido**.
        // El panel llama a esto cada pocos segundos: abrirlo tomaria un
        // cerrojo global del sistema y haria fallar los copiar y pegar de
        // otros programas, y leerlo seria mirar lo que la persona tiene
        // copiado todo el rato, sin ninguna necesidad.
        let clipboard = match nexus_clipboard::default_clipboard().probe() {
            Ok(true) => EngineCheck::working("el portapapeles responde y tiene texto".to_owned()),
            // Vacio no es un fallo: el portapapeles funciona y ahora no tiene
            // texto.
            Ok(false) => {
                EngineCheck::working("el portapapeles responde y no tiene texto".to_owned())
            }
            Err(error) => EngineCheck::failed(error.to_string()),
        };

        // Comprueba el privilegio sin apagar nada, para avisar antes y no el
        // dia que haga falta.
        let power = match nexus_power::default_power().probe() {
            Ok(()) => EngineCheck::working("esta cuenta puede apagar el equipo".to_owned()),
            Err(error) => EngineCheck::failed(error.to_string()),
        };

        EngineStatus {
            capture,
            input,
            clipboard,
            power,
        }
    }
}

/// Plataforma en la que corre este binario.
const fn host_platform() -> DevicePlatform {
    if cfg!(windows) {
        DevicePlatform::Windows
    } else if cfg!(target_os = "linux") {
        DevicePlatform::Linux
    } else {
        DevicePlatform::Unknown
    }
}

/// Lo que dura abierta la ventana de emparejamiento, para la interfaz.
#[must_use]
pub const fn pairing_ttl() -> Duration {
    DEFAULT_PAIRING_TTL
}

#[cfg(test)]
mod tests {
    use super::*;

    const NOW: Timestamp = Timestamp(1_730_000_000_000);

    fn service() -> HostService {
        HostService::open_ephemeral(DeviceIdentity::generate(DeviceId::new()))
            .expect("servicio en memoria")
    }

    #[test]
    fn por_omision_el_equipo_no_declara_nada_especial() {
        let host = service();
        assert_eq!(host.network_exposure().expect("lee"), (0, None));
    }

    #[test]
    fn se_puede_fijar_el_puerto_y_el_nombre_publico() {
        // Es la configuracion de quien aloja el servidor en su propio PC.
        let host = service();
        host.set_network_exposure(51_820, Some("casa.midominio.com"))
            .expect("guarda");
        assert_eq!(
            host.network_exposure().expect("lee"),
            (51_820, Some("casa.midominio.com".to_owned()))
        );
    }

    #[test]
    fn un_puerto_reservado_al_sistema_se_rechaza() {
        let host = service();
        let error = host
            .set_network_exposure(443, None)
            .expect_err("443 necesita permisos de administrador");
        assert!(matches!(error, HostError::InvalidInput(_)));
    }

    #[test]
    fn el_puerto_automatico_sigue_valiendo() {
        let host = service();
        host.set_network_exposure(0, None).expect("vale");
        assert_eq!(host.network_exposure().expect("lee").0, 0);
    }

    #[test]
    fn un_nombre_publico_en_blanco_cuenta_como_ninguno() {
        let host = service();
        host.set_network_exposure(1_024, Some("   "))
            .expect("guarda");
        assert_eq!(host.network_exposure().expect("lee").1, None);
    }

    fn controller() -> (DeviceIdentity, DeviceInfo) {
        let identity = DeviceIdentity::generate(DeviceId::new());
        let info = DeviceInfo {
            id: identity.device_id(),
            display_name: "iPad Pro".to_owned(),
            platform: DevicePlatform::IpadOs,
            role: DeviceRole::Controller,
            os_version: "18.1".to_owned(),
            app_version: "0.1.0".to_owned(),
        };
        (identity, info)
    }

    /// Un host con servidor configurado y la ventana abierta.
    fn esperando(unattended: bool) -> (HostService, PairingId) {
        let mut host = service();
        host.set_signaling_url("wss://nexus.example/v1/signaling")
            .expect("guarda la URL");
        let id = host
            .open_pairing(PermissionSet::standard(), unattended, NOW)
            .expect("abre")
            .id;
        (host, id)
    }

    /// Pide permiso y devuelve por donde llega la respuesta.
    fn pedir(
        host: &mut HostService,
        id: PairingId,
        quien: &(DeviceIdentity, DeviceInfo),
    ) -> oneshot::Receiver<PairingOutcome> {
        match host.request_pairing(id, quien.1.clone(), &quien.0.public_key().to_hex(), NOW) {
            PairingAnswer::Ask { answer, .. } => answer,
            PairingAnswer::Now(otro) => panic!("deberia preguntar a la persona: {otro:?}"),
        }
    }

    /// El recorrido entero: abrir, pedir, comparar y aprobar.
    fn emparejar(host: &mut HostService, permissions: PermissionSet) -> DeviceRecord {
        host.set_signaling_url("wss://nexus.example/v1/signaling")
            .expect("guarda la URL");
        let id = host.open_pairing(permissions, false, NOW).expect("abre").id;
        let quien = controller();
        let _espera = pedir(host, id, &quien);
        host.approve_pairing(&quien.0.public_key().fingerprint(), NOW)
            .expect("aprueba")
    }

    fn rechazo(answer: PairingAnswer) -> String {
        match answer {
            PairingAnswer::Now(PairingOutcome::Refused { reason }) => reason,
            otro => panic!("deberia rechazarse: {otro:?}"),
        }
    }

    #[test]
    fn asking_does_not_authorize_anyone() {
        let (mut host, id) = esperando(false);
        let quien = controller();
        let mut espera = pedir(&mut host, id, &quien);

        let visto = host.pending_pairing(NOW).expect("esta en pantalla");
        assert_eq!(visto.fingerprint, quien.0.public_key().short_fingerprint());
        assert!(espera.try_recv().is_err(), "nadie ha contestado");
        assert!(host.list_devices().expect("lista").is_empty());
    }

    #[test]
    fn approving_registers_with_the_chosen_permissions() {
        let (mut host, id) = esperando(true);
        let quien = controller();
        let mut espera = pedir(&mut host, id, &quien);
        let record = host
            .approve_pairing(&quien.0.public_key().fingerprint(), NOW)
            .expect("aprueba");

        assert_eq!(record.public_key, quien.0.public_key());
        assert_eq!(record.permissions, PermissionSet::standard());
        assert!(record.unattended_access);
        assert_eq!(
            espera.try_recv().expect("se le contesta"),
            PairingOutcome::Approved {
                permissions: PermissionSet::standard()
            }
        );
        assert!(host.current_pairing(NOW).is_none(), "la ventana se cierra");
    }

    #[test]
    fn approving_another_fingerprint_authorizes_nobody() {
        // La peticion en pantalla cambio entre mirar y pulsar.
        let (mut host, id) = esperando(false);
        let _espera = pedir(&mut host, id, &controller());
        let otra = controller().0.public_key().fingerprint();
        assert!(matches!(
            host.approve_pairing(&otra, NOW).unwrap_err(),
            HostError::PairingChanged
        ));
        assert!(host.list_devices().expect("lista").is_empty());
        assert!(host.pending_pairing(NOW).is_some(), "sigue en pantalla");
    }

    #[test]
    fn a_mismatch_refuses_and_closes_the_window() {
        let (mut host, id) = esperando(false);
        let quien = controller();
        let mut espera = pedir(&mut host, id, &quien);
        assert!(host.refuse_pairing());
        assert!(matches!(
            espera.try_recv().expect("se le contesta"),
            PairingOutcome::Refused { .. }
        ));
        rechazo(host.request_pairing(id, quien.1, &quien.0.public_key().to_hex(), NOW));
        assert!(host.list_devices().expect("lista").is_empty());
    }

    #[test]
    fn without_the_link_the_pc_does_not_even_ask() {
        let (mut host, id) = esperando(false);
        let quien = controller();
        let clave = quien.0.public_key().to_hex();
        rechazo(host.request_pairing(PairingId::new(), quien.1.clone(), &clave, NOW));
        rechazo(host.request_pairing(id, quien.1.clone(), "no-es-hex", NOW));
        rechazo(host.request_pairing(id, quien.1, &"00".repeat(32), NOW));
        assert!(host.pending_pairing(NOW).is_none());
    }

    #[test]
    fn an_expired_window_authorizes_nobody() {
        let (mut host, id) = esperando(false);
        let quien = controller();
        let huella = quien.0.public_key().fingerprint();
        let mut espera = pedir(&mut host, id, &quien);
        let tarde = Timestamp(NOW.0 + DEFAULT_PAIRING_TTL.as_millis() as u64);

        assert!(matches!(
            host.approve_pairing(&huella, tarde).unwrap_err(),
            HostError::NoPairingOpen
        ));
        assert!(espera.try_recv().is_ok(), "y se le dice al que esperaba");
        rechazo(host.request_pairing(id, quien.1, &quien.0.public_key().to_hex(), tarde));
        assert!(host.list_devices().expect("lista").is_empty());
    }

    #[test]
    fn only_one_device_waits_at_a_time() {
        let (mut host, id) = esperando(false);
        let primero = controller();
        let mut espera = pedir(&mut host, id, &primero);

        let otro = controller();
        rechazo(host.request_pairing(id, otro.1.clone(), &otro.0.public_key().to_hex(), NOW));

        // El mismo dispositivo si puede volver: es lo que hace al reconectar.
        let segunda = pedir(&mut host, id, &primero);
        assert!(matches!(
            espera.try_recv(),
            Err(oneshot::error::TryRecvError::Closed)
        ));

        // Y si se marcha, deja sitio y desaparece de la pantalla.
        drop(segunda);
        assert!(host.pending_pairing(NOW).is_none());
        let _tercera = pedir(&mut host, id, &otro);
    }

    #[test]
    fn a_known_identifier_with_another_key_is_never_overwritten() {
        let mut host = service();
        let record = emparejar(&mut host, PermissionSet::standard());
        let id = host
            .open_pairing(PermissionSet::full(), true, NOW)
            .expect("abre")
            .id;
        let impostor = DeviceIdentity::generate(record.info.id);
        rechazo(host.request_pairing(
            id,
            record.info.clone(),
            &impostor.public_key().to_hex(),
            NOW,
        ));
        assert_eq!(host.list_devices().expect("lista"), [record]);
    }

    #[test]
    fn a_paired_device_that_missed_the_answer_gets_it_again() {
        let mut host = service();
        let record = emparejar(&mut host, PermissionSet::view_only());
        let clave = record.public_key.to_hex();
        let pedir = |host: &mut HostService| {
            host.request_pairing(PairingId::new(), record.info.clone(), &clave, NOW)
        };
        assert!(matches!(
            pedir(&mut host),
            PairingAnswer::Now(PairingOutcome::Approved { permissions })
                if permissions == PermissionSet::view_only()
        ));

        // Revocado ya no: tiene que volver a aprobarlo una persona.
        host.revoke_device(record.info.id, NOW).expect("revoca");
        rechazo(pedir(&mut host));
    }

    #[test]
    fn without_a_server_there_is_nothing_to_open() {
        let mut host = service();
        assert!(matches!(
            host.open_pairing(PermissionSet::standard(), false, NOW)
                .unwrap_err(),
            HostError::InvalidInput(_)
        ));
        assert!(matches!(
            host.pairing_link(NOW).unwrap_err(),
            HostError::NoPairingOpen
        ));
    }

    #[test]
    fn opening_again_or_cancelling_kills_the_previous_link() {
        let (mut host, primera) = esperando(false);
        let segunda = host
            .open_pairing(PermissionSet::standard(), false, NOW)
            .expect("abre")
            .id;
        let quien = controller();
        let clave = quien.0.public_key().to_hex();
        rechazo(host.request_pairing(primera, quien.1.clone(), &clave, NOW));
        assert!(
            host.pairing_link(NOW)
                .expect("enlace")
                .contains(&segunda.to_string())
        );

        assert!(host.cancel_pairing());
        assert!(!host.cancel_pairing(), "ya no habia ninguna");
        rechazo(host.request_pairing(segunda, quien.1, &clave, NOW));
    }

    #[test]
    fn a_fresh_host_has_no_devices_and_no_pairing() {
        let mut host = service();
        assert!(host.list_devices().expect("lista").is_empty());
        assert!(host.current_pairing(NOW).is_none());
        assert!(host.pending_pairing(NOW).is_none());
    }

    #[test]
    fn the_host_describes_itself_with_real_data() {
        let host = service();
        let info = host.describe_self();
        assert_eq!(info.role, DeviceRole::Host);
        assert_eq!(info.id, host.device_id());
        assert!(!info.display_name.is_empty());
        assert!(!info.os_version.is_empty());
    }

    #[test]
    fn revoking_a_device_keeps_it_listed_but_inactive() {
        let mut host = service();
        let record = emparejar(&mut host, PermissionSet::standard());

        host.revoke_device(record.info.id, Timestamp(NOW.0 + 10))
            .expect("revoca");
        let devices = host.list_devices().expect("lista");
        assert_eq!(
            devices.len(),
            1,
            "queda en la lista para que se vea el historial"
        );
        assert!(!devices[0].is_active());
    }

    #[test]
    fn revoking_or_deleting_an_unknown_device_is_reported() {
        let mut host = service();
        let ghost = DeviceId::new();
        assert!(matches!(
            host.revoke_device(ghost, NOW).unwrap_err(),
            HostError::UnknownDevice { .. }
        ));
        assert!(matches!(
            host.delete_device(ghost).unwrap_err(),
            HostError::UnknownDevice { .. }
        ));
    }

    #[test]
    fn deleting_a_device_removes_it_from_the_list() {
        let mut host = service();
        let record = emparejar(&mut host, PermissionSet::standard());

        host.delete_device(record.info.id).expect("borra");
        assert!(host.list_devices().expect("lista").is_empty());
    }

    #[test]
    fn permissions_can_be_changed_after_pairing() {
        let mut host = service();
        let record = emparejar(&mut host, PermissionSet::view_only());

        let updated = host
            .set_device_permissions(record.info.id, PermissionSet::standard())
            .expect("cambia permisos");
        assert_eq!(updated.permissions, PermissionSet::standard());

        let reloaded = &host.list_devices().expect("lista")[0];
        assert_eq!(reloaded.permissions, PermissionSet::standard());
    }

    #[test]
    fn attending_on_open_is_off_until_someone_turns_it_on() {
        let host = service();
        assert!(!host.attend_on_open().expect("lee"));
        host.set_attend_on_open(true).expect("guarda");
        assert!(host.attend_on_open().expect("lee"));
        host.set_attend_on_open(false).expect("guarda");
        assert!(!host.attend_on_open().expect("lee"));
    }

    #[test]
    fn with_the_server_on_this_pc_the_link_uses_the_public_name() {
        let mut host = service();
        host.set_signaling_url("ws://127.0.0.1:8443/v1/signaling")
            .expect("guarda");
        host.open_pairing(PermissionSet::standard(), false, NOW)
            .expect("abre");

        // Sin nombre publico es una prueba en este PC.
        let link = host.pairing_link(NOW).expect("enlace");
        assert!(link.starts_with("http://127.0.0.1:8443/#"), "{link}");

        host.set_network_exposure(51820, Some("micasa.duckdns.org"))
            .expect("guarda");
        let link = host.pairing_link(NOW).expect("enlace");
        assert!(
            link.starts_with(
                "https://micasa.duckdns.org/#servidor=wss%3A%2F%2Fmicasa.duckdns.org%2Fv1%2Fsignaling&"
            ),
            "{link}"
        );

        host.set_network_exposure(51820, Some("198.51.100.7"))
            .expect("guarda");
        assert!(host.pairing_link(NOW).is_err());
    }

    #[test]
    fn the_signaling_url_must_use_tls() {
        let host = service();
        assert!(host.signaling_url().expect("lee").is_none());

        for bad in [
            "ws://nexus.example",
            "http://nexus.example",
            "nexus.example",
        ] {
            assert!(
                host.set_signaling_url(bad).is_err(),
                "{bad} no deberia aceptarse sin TLS"
            );
        }

        host.set_signaling_url("  wss://nexus.example/signaling  ")
            .expect("acepta wss");
        assert_eq!(
            host.signaling_url().expect("lee").as_deref(),
            Some("wss://nexus.example/signaling"),
            "debe guardarse recortada"
        );
    }

    #[test]
    #[cfg(not(windows))]
    fn fuera_de_windows_la_enumeracion_dice_que_no_hay_backend() {
        let host = service();
        let err = host.list_monitors().unwrap_err();
        assert!(
            matches!(
                err,
                HostError::Capture(nexus_capture::CaptureError::UnsupportedPlatform { .. })
            ),
            "debe decirlo claramente en lugar de devolver una lista vacia: {err:?}"
        );
    }

    #[test]
    #[cfg(windows)]
    fn en_windows_la_enumeracion_encuentra_al_menos_una_pantalla() {
        let host = service();
        let layout = host.list_monitors().expect("Windows deberia enumerar");
        assert!(
            !layout.is_empty(),
            "un equipo con escritorio tiene al menos una pantalla"
        );
        layout
            .validate()
            .expect("todas las pantallas deben ser validas");
        assert!(
            layout.primary().is_some(),
            "deberia haber una pantalla principal"
        );
    }

    #[test]
    fn el_estado_del_motor_refleja_la_plataforma_real() {
        let host = service();
        let status = host.engine_status();

        // Cada comprobacion explica lo que encontro, funcione o no.
        assert!(!status.capture.detail.is_empty());
        assert!(!status.input.detail.is_empty());

        if cfg!(windows) {
            assert!(
                status.input.working,
                "en Windows deberia haber inyeccion de entrada"
            );
        } else {
            assert!(!status.capture.working, "fuera de Windows no hay captura");
            assert!(!status.input.working, "fuera de Windows no hay inyeccion");
            assert!(!status.is_ready());
        }
    }

    #[test]
    fn a_host_opened_on_disk_keeps_its_devices_across_restarts() {
        let temp = tempfile::tempdir().expect("temporal");

        let device_id = {
            let mut host = HostService::open(temp.path()).expect("abre");
            emparejar(&mut host, PermissionSet::standard()).info.id
        };

        let host = HostService::open(temp.path()).expect("reabre");
        let devices = host.list_devices().expect("lista");
        assert_eq!(devices.len(), 1);
        assert_eq!(devices[0].info.id, device_id);
    }

    #[test]
    fn una_sesion_a_medias_se_cierra_al_volver_a_abrir() {
        let dir = tempfile::tempdir().expect("carpeta");
        let mut host = HostService::open(dir.path()).expect("abre");
        host.set_signaling_url("wss://nexus.example/v1/signaling")
            .expect("servidor");
        let device = emparejar(&mut host, PermissionSet::standard());
        let sesion = nexus_core::SessionId::new();
        host.store()
            .log_session_start(sesion, device.info.id, Timestamp::now(), None)
            .expect("anota el inicio");
        // Se cierra de golpe: nadie anota el final.
        drop(host);

        let host = HostService::open(dir.path()).expect("vuelve a abrir");
        let filas = host.store().list_sessions(10).expect("lee");
        assert_eq!(filas.len(), 1);
        assert!(filas[0].ended_at_ms.is_some());
        assert_eq!(
            filas[0].close_reason.as_deref(),
            Some(crate::store::INTERRUPTED)
        );
    }

    #[test]
    fn the_host_identity_is_stable_across_restarts() {
        let temp = tempfile::tempdir().expect("temporal");
        let first = HostService::open(temp.path()).expect("abre").public_key();
        let second = HostService::open(temp.path()).expect("reabre").public_key();
        assert_eq!(first, second);
    }
}
