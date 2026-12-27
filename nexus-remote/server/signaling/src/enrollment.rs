//! Directorio de identidades del servidor de senalizacion.
//!
//! # Que es y que no es
//!
//! Este directorio guarda una sola cosa: que clave publica corresponde a que
//! identificador de dispositivo. **No decide permisos y no decide confianza.**
//! Quien decide si un iPad puede controlar un PC es el host, en su propio
//! registro, y lo hace cada vez que llega una peticion de sesion.
//!
//! La separacion es deliberada. Si el servidor concediese permisos, un servidor
//! comprometido podria autorizarse dispositivos a si mismo. Tal como esta, lo
//! peor que puede hacer un servidor comprometido es negar el servicio o
//! intentar colocarse en medio, y eso ultimo lo detecta la atadura de sesion
//! (`nexus_security::binding`).
//!
//! # Por que hace falta entonces
//!
//! Por tres motivos concretos:
//!
//! 1. Para poder verificar la firma de quien se conecta hace falta su clave.
//! 2. Para que **nadie pueda apropiarse de un identificador ya conocido**: si
//!    el identificador existe y la clave no coincide, se rechaza la conexion.
//! 3. Para poder cortar a un dispositivo en el servidor, sin depender de que el
//!    host este encendido.
//!
//! # Primera conexion
//!
//! Un identificador que el servidor no ha visto nunca se trata segun el papel
//! que declara:
//!
//! - **Host**: exige el testigo de alta del servidor. Sin el, cualquiera podria
//!   registrar el identificador de un host antes que el propio host y
//!   quedarse con el. El testigo se compara en tiempo constante y no se
//!   escribe en ningun registro.
//! - **Controlador**: se acepta la clave que presente y queda atada a ese
//!   identificador. No hace falta testigo porque la decision que importa no es
//!   esta: el host comprobara despues si esa clave esta en su lista de
//!   dispositivos emparejados, y si no lo esta, la sesion no ocurre. Pedir
//!   testigo aqui obligaria a repartir un secreto del servidor a cada iPad
//!   para no ganar nada.
//!
//! # Que se recuerda entre arranques
//!
//! Solo los hosts, y solo si se configura un archivo. Sin el, un servidor que
//! se reinicia vuelve a pedir el testigo a un PC que ya lo presento, y nadie
//! tiene por que estar delante para escribirlo.
//!
//! Los controladores no se guardan: cualquiera puede darse de alta como tal, y
//! guardarlos dejaria que un desconocido llenara el archivo para siempre. El
//! archivo lleva claves publicas, ningun secreto.
//!
//! En memoria tampoco se quedan todos: a un controlador se le olvida cuando se
//! desconecta, salvo que algun host le haya aceptado una sesion.
//!
//! # A quien conoce cada host
//!
//! Cada host dice a quien conoce (`GuestList`), y a los demas no se les deja
//! llegar a el. No es un permiso: el host vuelve a comprobarlo todo. Sirve
//! ademas para que nadie se apropie del identificador de un telefono conocido
//! mientras el telefono no esta.

use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};

use nexus_core::device::DeviceRole;
use nexus_core::protocol::signaling::GuestList;
use nexus_core::{DeviceId, DeviceInfo, PairingId, PermissionSet, Timestamp};
use nexus_security::registry::{DeviceRecord, DeviceRegistry};
use nexus_security::{DevicePublicKey, SecurityResult, secret_matches};

/// Numero maximo de identidades que el directorio guarda.
///
/// Acota la memoria que puede hacer reservar quien se conecte repetidamente con
/// identificadores nuevos.
///
/// Es un servidor para un propietario y sus dispositivos: con esto sobra.
pub const DEFAULT_MAX_DEVICES: usize = 64;

/// Desconocidos conectados a la vez que se toleran.
///
/// Hacen falta algunos, porque un dispositivo que se va a emparejar es todavia
/// un desconocido. Es un tope aparte para que llenarlo no deje sin sitio a los
/// que un host ya conoce.
pub const MAX_STRANGERS: usize = 16;

/// Resultado de admitir una identidad.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Admission {
    /// El identificador ya estaba y la clave coincide.
    Known,
    /// Identificador nuevo: se acaba de registrar la clave.
    Enrolled,
}

/// Motivo por el que el servidor no admite una identidad.
///
/// Hacia el cliente todos se traducen al mismo rechazo generico: distinguirlos
/// confirmaria a un atacante que un identificador existe. El detalle se queda
/// en el registro del servidor.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Refusal {
    /// El identificador existe pero con otra clave: intento de apropiacion.
    KeyMismatch,
    /// Es un host desconocido y no presento testigo de alta.
    EnrollmentTokenRequired,
    /// Presento un testigo de alta que no es el configurado.
    EnrollmentTokenInvalid,
    /// El dispositivo esta revocado en el servidor.
    Revoked,
    /// El directorio esta lleno.
    DirectoryFull,
}

impl Refusal {
    /// Texto estable para el registro del servidor.
    #[must_use]
    pub const fn reason(self) -> &'static str {
        match self {
            Self::KeyMismatch => "clave distinta de la registrada",
            Self::EnrollmentTokenRequired => "host desconocido sin testigo de alta",
            Self::EnrollmentTokenInvalid => "testigo de alta incorrecto",
            Self::Revoked => "dispositivo revocado en el servidor",
            Self::DirectoryFull => "directorio de identidades lleno",
        }
    }
}

/// Directorio de identidades conocidas por el servidor.
#[derive(Debug)]
pub struct EnrollmentStore {
    devices: HashMap<DeviceId, DeviceRecord>,
    host_enrollment_token: String,
    max_devices: usize,
    hosts_file: Option<PathBuf>,
    /// A quien conoce cada host que lo ha dicho.
    guests: HashMap<DeviceId, GuestList>,
    /// Controladores a los que un host ya acepto una sesion.
    accepted: HashSet<DeviceId>,
}

impl EnrollmentStore {
    /// Crea el directorio con el testigo de alta de hosts.
    #[must_use]
    pub fn new(host_enrollment_token: String) -> Self {
        Self::with_capacity(host_enrollment_token, DEFAULT_MAX_DEVICES)
    }

    /// Recuerda los hosts en un archivo, y recupera los que ya hubiera.
    ///
    /// # Errors
    ///
    /// Si el archivo existe y no se puede leer o entender. No se empieza de cero
    /// en silencio: eso volveria a pedir el testigo a todos los equipos sin
    /// decir por que.
    pub fn remember_hosts_in(mut self, path: &Path) -> std::io::Result<Self> {
        match std::fs::read(path) {
            Ok(bytes) => {
                let hosts: Vec<DeviceRecord> = serde_json::from_slice(&bytes)?;
                self.devices.extend(
                    hosts
                        .into_iter()
                        .filter(|host| host.info.role == DeviceRole::Host)
                        .map(|host| (host.info.id, host)),
                );
            }
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
            Err(error) => return Err(error),
        }
        self.hosts_file = Some(path.to_owned());
        // Se escribe ya: una carpeta sin permisos se descubre al arrancar, y no
        // el dia que el PC se reinicia sin nadie delante.
        self.save_hosts()?;
        Ok(self)
    }

    /// Guarda los hosts, si hay donde.
    ///
    /// Se llama cuando un host nuevo ya demostro tener su clave. Se escribe
    /// aparte y se sustituye de una vez, para que un corte a mitad no deje un
    /// archivo a medias.
    ///
    /// # Errors
    ///
    /// Si el archivo no se puede escribir.
    pub fn save_hosts(&self) -> std::io::Result<()> {
        let Some(path) = &self.hosts_file else {
            return Ok(());
        };
        let hosts: Vec<&DeviceRecord> = self
            .devices
            .values()
            .filter(|device| device.info.role == DeviceRole::Host)
            .collect();
        let temporary = path.with_extension("nuevo");
        std::fs::write(&temporary, serde_json::to_vec_pretty(&hosts)?)?;
        std::fs::rename(&temporary, path)
    }

    /// Crea el directorio indicando tambien el tope de identidades.
    #[must_use]
    pub fn with_capacity(host_enrollment_token: String, max_devices: usize) -> Self {
        Self {
            devices: HashMap::new(),
            host_enrollment_token,
            max_devices,
            hosts_file: None,
            guests: HashMap::new(),
            accepted: HashSet::new(),
        }
    }

    /// Numero de identidades registradas.
    #[must_use]
    pub fn len(&self) -> usize {
        self.devices.len()
    }

    /// Indica si no hay ninguna identidad registrada.
    #[must_use]
    pub fn is_empty(&self) -> bool {
        self.devices.is_empty()
    }

    /// Comprueba y registra la identidad que presenta una conexion.
    ///
    /// # Errors
    ///
    /// La variante de [`Refusal`] que corresponda. El llamante debe traducirla
    /// a un rechazo generico antes de contestar al cliente.
    pub fn admit(
        &mut self,
        info: &DeviceInfo,
        public_key: &DevicePublicKey,
        enrollment_token: Option<&str>,
        now: Timestamp,
    ) -> Result<Admission, Refusal> {
        if let Some(existing) = self.devices.get(&info.id) {
            if existing.revoked_at.is_some() {
                return Err(Refusal::Revoked);
            }
            if existing.public_key != *public_key {
                return Err(Refusal::KeyMismatch);
            }
            return Ok(Admission::Known);
        }

        if info.role == DeviceRole::Host {
            match enrollment_token {
                None => return Err(Refusal::EnrollmentTokenRequired),
                Some(token) if !secret_matches(&self.host_enrollment_token, token) => {
                    return Err(Refusal::EnrollmentTokenInvalid);
                }
                Some(_) => {}
            }
        }

        if self.devices.len() >= self.max_devices {
            return Err(Refusal::DirectoryFull);
        }
        if info.role == DeviceRole::Controller {
            match self.known_key(info.id, public_key) {
                Some(false) => return Err(Refusal::KeyMismatch),
                None if self.strangers() >= MAX_STRANGERS => {
                    return Err(Refusal::DirectoryFull);
                }
                Some(true) | None => {}
            }
        }

        self.devices.insert(
            info.id,
            DeviceRecord::new(
                info.clone(),
                public_key.clone(),
                // El servidor no concede permisos. El conjunto vacio deja claro
                // que esta decision no se toma aqui.
                PermissionSet::empty(),
                false,
                now,
            ),
        );
        Ok(Admission::Enrolled)
    }

    /// Si algun host conoce este identificador, y si es con esta clave.
    fn known_key(&self, device_id: DeviceId, key: &DevicePublicKey) -> Option<bool> {
        let fingerprint = key.fingerprint();
        self.guests
            .values()
            .flat_map(|list| &list.devices)
            .filter(|guest| guest.device_id == device_id)
            .map(|guest| guest.key_fingerprint == fingerprint)
            .reduce(|una, otra| una || otra)
    }

    /// Controladores registrados que no conoce ningun host.
    fn strangers(&self) -> usize {
        self.devices
            .iter()
            .filter(|(id, device)| {
                device.info.role == DeviceRole::Controller
                    && !self.accepted.contains(id)
                    && self.known_key(**id, &device.public_key).is_none()
            })
            .count()
    }

    /// Anota a quien conoce un host. `None` si es de los que no lo dicen.
    ///
    /// Devuelve los controladores que estaban usando el identificador de uno de
    /// ellos con otra clave. Quedan olvidados, y hay que desconectarlos.
    pub fn set_guests(&mut self, host: DeviceId, list: Option<GuestList>) -> Vec<DeviceId> {
        let Some(list) = list else {
            self.guests.remove(&host);
            return Vec::new();
        };
        let ids: Vec<DeviceId> = list.devices.iter().map(|guest| guest.device_id).collect();
        self.guests.insert(host, list);

        ids.into_iter()
            .filter(|id| {
                let impostor = self.devices.get(id).is_some_and(|device| {
                    device.info.role == DeviceRole::Controller
                        && self.known_key(*id, &device.public_key) == Some(false)
                });
                if impostor {
                    self.devices.remove(id);
                    self.accepted.remove(id);
                }
                impostor
            })
            .collect()
    }

    /// Si a este host se le puede molestar con una peticion de este controlador.
    #[must_use]
    pub fn host_knows(&self, host: DeviceId, controller: DeviceId) -> bool {
        let Some(list) = self.guests.get(&host) else {
            return true;
        };
        let Some(device) = self.devices.get(&controller) else {
            return false;
        };
        let fingerprint = device.public_key.fingerprint();
        list.devices
            .iter()
            .any(|guest| guest.device_id == controller && guest.key_fingerprint == fingerprint)
    }

    /// Si este host espera a alguien nuevo con este emparejamiento.
    #[must_use]
    pub fn host_expects(&self, host: DeviceId, pairing_id: PairingId) -> bool {
        self.guests
            .get(&host)
            .is_none_or(|list| list.pairing == Some(pairing_id))
    }

    /// Anota que un host acepto a este controlador.
    ///
    /// Desde aqui se recuerda su clave aunque se desconecte: nadie mas podra
    /// presentarse con su identificador.
    pub fn accepted_by_a_host(&mut self, controller: DeviceId) {
        self.accepted.insert(controller);
    }

    /// Un controlador se desconecto: si no lo ha aceptado nadie, se olvida.
    pub fn disconnected(&mut self, device_id: DeviceId) {
        let olvidar = self.devices.get(&device_id).is_some_and(|device| {
            device.info.role == DeviceRole::Controller
                && device.is_active()
                && !self.accepted.contains(&device_id)
        });
        if olvidar {
            self.devices.remove(&device_id);
        }
    }

    /// Olvida un alta que no demostro tener la clave.
    ///
    /// Si entre tanto la demostro otra conexion suya, no se toca.
    pub fn forget_unproven(&mut self, device_id: DeviceId) {
        if self
            .devices
            .get(&device_id)
            .is_some_and(|device| device.last_seen.is_none())
        {
            self.devices.remove(&device_id);
        }
    }

    /// Olvida una identidad registrada.
    ///
    /// Se usa cuando un dispositivo se dio de alta al presentarse pero no llego
    /// a demostrar que tiene la clave privada. Sin esto, cualquiera podria
    /// llenar el directorio presentandose con identificadores nuevos y sin
    /// firmar nunca nada.
    ///
    /// Devuelve `true` si existia.
    pub fn forget(&mut self, device_id: DeviceId) -> bool {
        self.devices.remove(&device_id).is_some()
    }

    /// Papel declarado por un dispositivo registrado.
    #[must_use]
    pub fn role_of(&self, device_id: DeviceId) -> Option<DeviceRole> {
        self.devices.get(&device_id).map(|d| d.info.role)
    }
}

impl DeviceRegistry for EnrollmentStore {
    fn get(&self, device_id: DeviceId) -> Option<DeviceRecord> {
        self.devices.get(&device_id).cloned()
    }

    fn upsert(&mut self, device_id: DeviceId, record: DeviceRecord) -> SecurityResult<()> {
        self.devices.insert(device_id, record);
        Ok(())
    }

    fn revoke(&mut self, device_id: DeviceId, now: Timestamp) -> SecurityResult<bool> {
        match self.devices.get_mut(&device_id) {
            Some(record) if record.revoked_at.is_none() => {
                record.revoked_at = Some(now);
                Ok(true)
            }
            _ => Ok(false),
        }
    }

    fn touch(&mut self, device_id: DeviceId, now: Timestamp) -> SecurityResult<()> {
        if let Some(record) = self.devices.get_mut(&device_id) {
            record.last_seen = Some(now);
        }
        Ok(())
    }

    fn list(&self) -> Vec<(DeviceId, DeviceRecord)> {
        self.devices
            .iter()
            .map(|(id, record)| (*id, record.clone()))
            .collect()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use nexus_core::device::DevicePlatform;
    use nexus_security::DeviceIdentity;

    const NOW: Timestamp = Timestamp(1_730_000_000_000);
    const TOKEN: &str = "testigo-de-alta-del-servidor";

    #[test]
    fn a_known_host_does_not_need_the_token_after_a_restart() {
        let dir = tempfile::tempdir().expect("carpeta");
        let path = dir.path().join("hosts.json");
        let abrir = || {
            EnrollmentStore::new(TOKEN.to_owned())
                .remember_hosts_in(&path)
                .expect("abre")
        };
        let pc = info(DeviceRole::Host);
        let clave = DeviceIdentity::generate(pc.id).public_key();
        let ipad = info(DeviceRole::Controller);
        let clave_ipad = DeviceIdentity::generate(ipad.id).public_key();

        let mut antes = abrir();
        antes.admit(&pc, &clave, Some(TOKEN), NOW).expect("alta");
        antes.admit(&ipad, &clave_ipad, None, NOW).expect("alta");
        antes.save_hosts().expect("guarda");

        let mut despues = abrir();
        assert_eq!(despues.len(), 1, "los controladores no se guardan");
        assert_eq!(despues.admit(&pc, &clave, None, NOW), Ok(Admission::Known));
        // Y sigue sin poder apropiarse nadie de su identificador.
        assert_eq!(
            despues.admit(&pc, &clave_ipad, Some(TOKEN), NOW),
            Err(Refusal::KeyMismatch)
        );
        let texto = std::fs::read_to_string(&path).expect("lee");
        assert!(!texto.contains(TOKEN), "el testigo no se guarda");
    }

    #[test]
    fn a_damaged_hosts_file_is_not_ignored() {
        let dir = tempfile::tempdir().expect("carpeta");
        let path = dir.path().join("hosts.json");
        std::fs::write(&path, "{esto no es").expect("escribe");
        assert!(
            EnrollmentStore::new(TOKEN.to_owned())
                .remember_hosts_in(&path)
                .is_err()
        );
        assert_eq!(std::fs::read_to_string(&path).expect("lee"), "{esto no es");
    }

    fn info(role: DeviceRole) -> DeviceInfo {
        DeviceInfo {
            id: DeviceId::new(),
            display_name: match role {
                DeviceRole::Host => "PC del salon".to_owned(),
                DeviceRole::Controller => "iPad Pro".to_owned(),
            },
            platform: match role {
                DeviceRole::Host => DevicePlatform::Windows,
                DeviceRole::Controller => DevicePlatform::IpadOs,
            },
            role,
            os_version: "1.0".to_owned(),
            app_version: "0.1.0".to_owned(),
        }
    }

    fn store() -> EnrollmentStore {
        EnrollmentStore::new(TOKEN.to_owned())
    }

    fn key() -> DevicePublicKey {
        DeviceIdentity::generate(DeviceId::new()).public_key()
    }

    #[test]
    fn a_host_with_the_right_token_is_enrolled() {
        let mut store = store();
        let host = info(DeviceRole::Host);
        assert_eq!(
            store.admit(&host, &key(), Some(TOKEN), NOW),
            Ok(Admission::Enrolled)
        );
        assert_eq!(store.len(), 1);
        assert_eq!(store.role_of(host.id), Some(DeviceRole::Host));
    }

    #[test]
    fn a_new_host_without_a_token_is_refused() {
        let mut store = store();
        assert_eq!(
            store.admit(&info(DeviceRole::Host), &key(), None, NOW),
            Err(Refusal::EnrollmentTokenRequired)
        );
        assert!(store.is_empty(), "no debe quedar registrado");
    }

    #[test]
    fn a_new_host_with_a_wrong_token_is_refused() {
        let mut store = store();
        assert_eq!(
            store.admit(&info(DeviceRole::Host), &key(), Some("otro"), NOW),
            Err(Refusal::EnrollmentTokenInvalid)
        );
        assert!(store.is_empty());
    }

    #[test]
    fn a_controller_needs_no_token() {
        // La decision que importa no es esta: la toma el host al comprobar su
        // lista de dispositivos emparejados.
        let mut store = store();
        assert_eq!(
            store.admit(&info(DeviceRole::Controller), &key(), None, NOW),
            Ok(Admission::Enrolled)
        );
    }

    #[test]
    fn a_known_device_with_the_same_key_is_recognised() {
        let mut store = store();
        let device = info(DeviceRole::Controller);
        let device_key = key();
        store
            .admit(&device, &device_key, None, NOW)
            .expect("primera vez");
        assert_eq!(
            store.admit(&device, &device_key, None, NOW),
            Ok(Admission::Known)
        );
        assert_eq!(store.len(), 1, "no debe duplicarse");
    }

    #[test]
    fn taking_over_a_known_identifier_is_refused() {
        // El ataque: alguien conoce el identificador de un dispositivo (que es
        // publico, aparece en una invitacion) e intenta conectarse con una
        // clave propia.
        let mut store = store();
        let device = info(DeviceRole::Controller);
        store
            .admit(&device, &key(), None, NOW)
            .expect("primera vez");

        assert_eq!(
            store.admit(&device, &key(), None, NOW),
            Err(Refusal::KeyMismatch)
        );
    }

    #[test]
    fn a_token_does_not_let_you_take_over_an_identifier() {
        // Ni siquiera con el testigo correcto: el testigo sirve para dar de
        // alta, no para desplazar a un dispositivo ya registrado.
        let mut store = store();
        let host = info(DeviceRole::Host);
        store
            .admit(&host, &key(), Some(TOKEN), NOW)
            .expect("primera vez");

        assert_eq!(
            store.admit(&host, &key(), Some(TOKEN), NOW),
            Err(Refusal::KeyMismatch)
        );
    }

    #[test]
    fn an_unproven_enrolment_can_be_forgotten() {
        // El caso: alguien se presenta con un identificador nuevo y no firma el
        // reto. Esa identidad no debe quedarse ocupando sitio.
        let mut store = store();
        let device = info(DeviceRole::Controller);
        store.admit(&device, &key(), None, NOW).expect("alta");
        assert_eq!(store.len(), 1);

        assert!(store.forget(device.id));
        assert!(store.is_empty());
        assert!(!store.forget(device.id), "la segunda vez ya no existe");
    }

    #[test]
    fn a_revoked_device_cannot_come_back() {
        let mut store = store();
        let device = info(DeviceRole::Controller);
        let device_key = key();
        store
            .admit(&device, &device_key, None, NOW)
            .expect("primera vez");

        assert!(store.revoke(device.id, NOW).expect("revoca"));
        assert_eq!(
            store.admit(&device, &device_key, None, NOW),
            Err(Refusal::Revoked)
        );
    }

    #[test]
    fn revoking_twice_reports_no_change() {
        let mut store = store();
        let device = info(DeviceRole::Controller);
        store.admit(&device, &key(), None, NOW).expect("alta");
        assert!(store.revoke(device.id, NOW).expect("revoca"));
        assert!(!store.revoke(device.id, NOW).expect("ya estaba"));
    }

    #[test]
    fn revoking_an_unknown_device_reports_no_change() {
        let mut store = store();
        assert!(!store.revoke(DeviceId::new(), NOW).expect("no existe"));
    }

    #[test]
    fn the_directory_has_a_size_limit() {
        let mut store = EnrollmentStore::with_capacity(TOKEN.to_owned(), 2);
        for _ in 0..2 {
            store
                .admit(&info(DeviceRole::Controller), &key(), None, NOW)
                .expect("cabe");
        }
        assert_eq!(
            store.admit(&info(DeviceRole::Controller), &key(), None, NOW),
            Err(Refusal::DirectoryFull)
        );
    }

    #[test]
    fn enrolled_devices_carry_no_permissions() {
        // El servidor no concede permisos; si algun dia este registro empieza a
        // llevarlos, esta prueba falla y obliga a revisarlo.
        let mut store = store();
        let device = info(DeviceRole::Controller);
        store.admit(&device, &key(), None, NOW).expect("alta");
        let record = store.get(device.id).expect("registrado");
        assert_eq!(record.permissions, PermissionSet::empty());
        assert!(!record.unattended_access);
    }

    #[test]
    fn a_server_without_a_token_configured_enrolls_no_hosts() {
        // Una configuracion sin testigo no debe dejar pasar a un host nuevo ni
        // presentando una cadena vacia.
        let mut store = EnrollmentStore::new(String::new());
        assert_eq!(
            store.admit(&info(DeviceRole::Host), &key(), Some(""), NOW),
            Err(Refusal::EnrollmentTokenInvalid)
        );
    }

    #[test]
    fn touch_records_the_last_connection() {
        let mut store = store();
        let device = info(DeviceRole::Controller);
        store.admit(&device, &key(), None, NOW).expect("alta");
        store.touch(device.id, NOW).expect("anota");
        assert_eq!(store.get(device.id).expect("existe").last_seen, Some(NOW));
    }

    #[test]
    fn the_authenticator_can_use_this_store() {
        // El flujo de autenticacion completo de la etapa 1 se reutiliza tal
        // cual: este directorio solo cambia de donde salen las claves.
        use nexus_security::registry::AuthRequest;
        use nexus_security::{AuthRole, AuthTranscript, Authenticator, Nonce};

        let mut store = store();
        let device = info(DeviceRole::Controller);
        let identity = DeviceIdentity::generate(device.id);
        store
            .admit(&device, &identity.public_key(), None, NOW)
            .expect("alta");

        let mut authenticator = Authenticator::new(store);
        let challenge = authenticator.issue_challenge(NOW).expect("reto");
        let client_nonce = Nonce::generate();
        let transcript = AuthTranscript::new(
            challenge.nonce,
            client_nonce,
            device.id,
            AuthRole::Controller,
            NOW,
        );

        let outcome = authenticator
            .verify(
                &AuthRequest {
                    device_id: device.id,
                    server_nonce: challenge.nonce,
                    client_nonce,
                    role: AuthRole::Controller,
                    timestamp: NOW,
                    signature_hex: identity.sign_hex(&transcript.to_bytes()),
                },
                NOW,
            )
            .expect("deberia autenticar");
        assert_eq!(outcome.device.info.id, device.id);
    }

    fn lista(devices: &[(DeviceId, &DevicePublicKey)]) -> GuestList {
        GuestList {
            devices: devices
                .iter()
                .map(|(device_id, key)| nexus_core::protocol::signaling::Guest {
                    device_id: *device_id,
                    key_fingerprint: key.fingerprint(),
                })
                .collect(),
            pairing: None,
        }
    }

    #[test]
    fn los_desconocidos_no_dejan_sin_sitio_a_los_conocidos() {
        let mut store = store();
        let iphone = info(DeviceRole::Controller);
        let clave = key();
        store.set_guests(DeviceId::new(), Some(lista(&[(iphone.id, &clave)])));

        for _ in 0..MAX_STRANGERS {
            store
                .admit(&info(DeviceRole::Controller), &key(), None, NOW)
                .expect("cabe");
        }
        assert_eq!(
            store.admit(&info(DeviceRole::Controller), &key(), None, NOW),
            Err(Refusal::DirectoryFull)
        );
        assert_eq!(
            store.admit(&iphone, &clave, None, NOW),
            Ok(Admission::Enrolled)
        );
    }

    #[test]
    fn a_un_desconocido_se_le_olvida_al_irse_y_a_uno_aceptado_no() {
        let mut store = store();
        let (pasa, queda) = (info(DeviceRole::Controller), info(DeviceRole::Controller));
        for quien in [&pasa, &queda] {
            store.admit(quien, &key(), None, NOW).expect("entra");
        }
        store.accepted_by_a_host(queda.id);
        store.disconnected(pasa.id);
        store.disconnected(queda.id);

        assert_eq!(store.role_of(pasa.id), None);
        // Y su identificador sigue siendo suyo.
        assert_eq!(
            store.admit(&queda, &key(), None, NOW),
            Err(Refusal::KeyMismatch)
        );
    }

    #[test]
    fn nadie_ocupa_el_identificador_de_un_dispositivo_conocido() {
        let mut store = store();
        let iphone = info(DeviceRole::Controller);
        let (suya, ajena) = (key(), key());

        // Se adelanta alguien, antes de que el host diga a quien conoce.
        store.admit(&iphone, &ajena, None, NOW).expect("entra");
        let fuera = store.set_guests(DeviceId::new(), Some(lista(&[(iphone.id, &suya)])));
        assert_eq!(fuera, vec![iphone.id]);

        // Y despues ya no puede.
        assert_eq!(
            store.admit(&iphone, &ajena, None, NOW),
            Err(Refusal::KeyMismatch)
        );
        assert_eq!(
            store.admit(&iphone, &suya, None, NOW),
            Ok(Admission::Enrolled)
        );
        // Volver a decir lo mismo no echa a nadie.
        assert!(
            store
                .set_guests(DeviceId::new(), Some(lista(&[(iphone.id, &suya)])))
                .is_empty()
        );
    }

    #[test]
    fn solo_pasan_los_que_el_host_conoce_y_sin_lista_todos() {
        let mut store = store();
        let host = DeviceId::new();
        let (uno, otro) = (info(DeviceRole::Controller), info(DeviceRole::Controller));
        let clave = key();
        store.admit(&uno, &clave, None, NOW).expect("entra");
        store.admit(&otro, &key(), None, NOW).expect("entra");
        let abierto = PairingId::new();
        assert!(store.host_knows(host, otro.id) && store.host_expects(host, abierto));

        let mut admitidos = lista(&[(uno.id, &clave)]);
        admitidos.pairing = Some(abierto);
        store.set_guests(host, Some(admitidos));
        assert!(store.host_knows(host, uno.id));
        assert!(!store.host_knows(host, otro.id));
        assert!(store.host_expects(host, abierto));
        assert!(!store.host_expects(host, PairingId::new()));

        store.set_guests(host, None);
        assert!(store.host_knows(host, otro.id));
    }
}
