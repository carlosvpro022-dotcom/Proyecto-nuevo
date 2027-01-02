//! Un host real con una pantalla sintetica, para poder ejecutar el cliente web.
//!
//! No es una demostracion ni un producto: es **el otro extremo** que hace falta
//! para que el cliente web se pueda ejecutar y comprobar en esta maquina.
//! Arranca el servidor de senalizacion de verdad y el bucle de verdad del host,
//! con su autenticacion, su atadura de sesion y su envio de pantalla.
//!
//! Lo unico que no es real son los pixeles: la captura solo funciona en
//! Windows, asi que los fotogramas vienen de [`SyntheticCapturer`], que es
//! color plano y lo dice en su nombre. Con `NEXUS_PRUEBAS_TEXTO` son texto en
//! movimiento, para probar una red lenta.
//!
//! Nadie esta emparejado al arrancar. Lo que en el producto hace una persona en
//! el panel se le dice aqui por la entrada estandar, una orden por linea, y
//! llama a lo mismo que llaman los botones:
//!
//! ```text
//! emparejar [desatendido] abre la ventana (responde ENLACE <url>)
//! autorizar <huella>     la huella completa coincide
//! no-coincide            rechaza y cierra la ventana
//! aceptar / rechazar     contesta a la sesion que este llamando
//! cortar                 corta la sesion en curso
//! revocar                retira la autorizacion a todos los dispositivos
//! compartir <json>       comparte estas carpetas: `[["Nombre", "/ruta"], ...]`
//! copiar <json>          deja ese texto en el portapapeles; `null` lo vacia
//! solo-ver-y-tocar       les quita los demas permisos
//! quieta / mover         para el texto en movimiento, o lo deja seguir
//! raton no / raton si    Windows deja de aceptar el raton, o lo acepta otra vez
//! sonido <como>          `suena` (440 Hz a la izquierda, 1000 a la derecha), `calla`,
//!                        `cambia` de altavoces, o `falta` porque no hay
//! ```
//!
//! Con `NEXUS_PRUEBAS_AGENTE`, el escritorio se maneja a traves de un agente, como hara
//! el servicio, en lugar de directamente.
//!
//! Escribe una linea JSON en la salida con la URL, el identificador y la clave
//! publica del host. Despues, `ENTRADA ...` por cada orden de raton o teclado,
//! `COPIADO <json>` por cada texto que llega al portapapeles, `SONIDO empieza` y
//! `SONIDO para` segun se captura o no,
//! `PIDE <huella corta> <huella completa>` cuando un dispositivo pide permiso y
//! `LLAMA <nombre>` cuando uno quiere conectarse. Se queda atendiendo hasta que
//! se le mate.

use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, LazyLock, Mutex, PoisonError};
use std::time::{Duration, Instant};

use nexus_agent::wire::LANES;
use nexus_agent::{AgentLanes, CoreLanes, RemoteDesktop, Stream};
use nexus_audio::{AudioBuffer, AudioCapturer, AudioError, AudioFormat, AudioResult};
use nexus_capture::capturer::ScreenCapturer;
use nexus_capture::error::CaptureError;
use nexus_capture::frame::{Frame, PixelFormat};
use nexus_clipboard::{Clipboard, ClipboardError, ClipboardResult, check_text};
use nexus_core::device::{DeviceInfo, DevicePlatform, DeviceRole};
use nexus_core::monitor::{MonitorInfo, MonitorLayout};
use nexus_core::{DeviceId, Permission, PermissionSet, SessionId, Timestamp};
use nexus_file_transfer::SharedRoot;
use nexus_input::{InputError, InputInjector, InputResult, ResolvedInput};
use nexus_security::DeviceIdentity;
use nexus_signaling::{AppState, Config};
use nexus_windows_host::HostService;
use nexus_windows_host::cut::SessionCut;
use nexus_windows_host::desktop::{Desktop, LocalDesktop};
use nexus_windows_host::door::SessionDoor;
use nexus_windows_host::runtime::{HostRuntime, InjectorSource, RuntimeConfig, RuntimeEvent};
use nexus_windows_host::screen::CapturerSource;
use nexus_windows_host::supervisor::StoreLookup;

/// El escritorio de pruebas, directamente o a traves de un agente.
fn escritorio() -> Arc<dyn Desktop> {
    let propio = Arc::new(LocalDesktop {
        injectors: Arc::new(EntradaEscrita),
        capturers: Arc::new(PantallaSintetica),
        clipboards: || Box::new(PortapapelesEscrito),
        sounds: || Box::new(Tonos::default()),
        announcer: |quien| eprintln!("[host] se ensena: {quien:?}"),
    });
    if std::env::var_os("NEXUS_PRUEBAS_AGENTE").is_none() {
        return propio;
    }
    let (suyas, nuestras): (Vec<Stream>, Vec<Stream>) = (0..LANES.len())
        .map(|_| {
            let (a, b) = tokio::io::duplex(64 * 1024);
            (Box::new(a) as Stream, Box::new(b) as Stream)
        })
        .unzip();
    let vias = |v: Vec<Stream>| v.try_into().ok().expect("son cinco");
    let remoto = RemoteDesktop::new().expect("hilos del agente");
    let puerta = remoto.attacher();
    let nuestras = CoreLanes::new(vias(nuestras));
    remoto
        .runtime()
        .spawn(async move { puerta.attach(nuestras).await });
    tokio::spawn(nexus_agent::serve(propio, AgentLanes::new(vias(suyas))));
    eprintln!("[host] el escritorio va por un agente");
    Arc::new(remoto)
}

/// Testigo de alta del servidor que se arranca aqui.
const TESTIGO: &str = "testigo-de-alta-del-host-de-pruebas-del-cliente-web";

/// Las pantallas del equipo. La orden `pantallas` las cambia: `pantallas 1 2`.
static PANTALLAS: LazyLock<Arc<Mutex<MonitorLayout>>> =
    LazyLock::new(|| Arc::new(Mutex::new(pantallas("1"))));

/// Las que se digan de las dos que puede haber: la principal y una mas pequena, a su
/// derecha. Los numeros se dan en orden, como hace Windows.
fn pantallas(cuales: &str) -> MonitorLayout {
    let principal = pantalla().0.remove(0);
    let segunda = MonitorInfo {
        name: "Pantalla pequena".to_owned(),
        width: 800,
        height: 600,
        origin_x: 1_280,
        is_primary: false,
        ..principal.clone()
    };
    let elegidas = [("1", principal), ("2", segunda)]
        .into_iter()
        .filter(|(n, _)| cuales.split(' ').any(|c| c == *n));
    MonitorLayout(
        elegidas
            .zip(0..)
            .map(|((_, m), index)| MonitorInfo { index, ..m })
            .collect(),
    )
}

/// La pantalla que el host declara al arrancar.
fn pantalla() -> MonitorLayout {
    MonitorLayout(vec![MonitorInfo {
        index: 0,
        name: "Pantalla de pruebas".to_owned(),
        width: 1_280,
        height: 720,
        origin_x: 0,
        origin_y: 0,
        scale_percent: 100,
        is_primary: true,
        refresh_hz: Some(60),
    }])
}

/// Fuente del capturador sintetico. **No es captura.**
struct PantallaSintetica;

impl CapturerSource for PantallaSintetica {
    fn create(&self) -> Result<Box<dyn ScreenCapturer>, CaptureError> {
        if std::env::var_os("NEXUS_PRUEBAS_TEXTO").is_some() {
            return Ok(Box::new(TextoEnMovimiento::new()));
        }
        Ok(Box::new(nexus_capture::SyntheticCapturer::following(
            Arc::clone(&PANTALLAS),
        )))
    }

    fn monitors(&self) -> Option<MonitorLayout> {
        let ahora = PANTALLAS.lock().unwrap_or_else(PoisonError::into_inner);
        Some(ahora.clone())
    }
}

/// Si el texto en movimiento esta parado, como un escritorio que nadie toca.
static QUIETA: AtomicBool = AtomicBool::new(false);

/// Texto que se desplaza junto a un video, con la hora dibujada arriba. **No es captura.**
///
/// El color plano casi no ocupa, y para probar una red lenta hace falta algo que la
/// llene. La hora son 16 casillas, blancas o negras: los 16 bits bajos de los
/// milisegundos. Quien la lee en el navegador sabe cuanto hace que se pinto.
struct TextoEnMovimiento {
    texto: Vec<u8>,
    fila: usize,
    azar: u32,
}

const PASO: usize = 1_280 * 4;
const FILAS: usize = 720 * 4;

impl TextoEnMovimiento {
    fn new() -> Self {
        let mut texto = vec![255; PASO * FILAS];
        for (i, pixel) in texto.chunks_mut(4).enumerate() {
            let (x, y) = (i % 1_280, i / 1_280);
            // Letras de 8x16 con trazos de 2x2, siempre las mismas.
            let trazo = ((x / 2) as u32)
                .wrapping_mul(0x9E37_79B1)
                .wrapping_add(((y / 2) as u32).wrapping_mul(0x85EB_CA77));
            let tinta = (trazo ^ (trazo >> 15)).wrapping_mul(0x2C1B_3C6D) >> 30 == 0;
            if tinta && x % 8 < 6 && y % 16 < 12 {
                pixel.copy_from_slice(&[40, 30, 30, 255]);
            }
        }
        Self {
            texto,
            fila: 0,
            azar: 1,
        }
    }
}

impl ScreenCapturer for TextoEnMovimiento {
    fn name(&self) -> &'static str {
        "texto de pruebas"
    }

    fn enumerate_monitors(&self) -> Result<MonitorLayout, CaptureError> {
        Ok(pantalla())
    }

    fn select_monitor(&mut self, _: u8) -> Result<(), CaptureError> {
        Ok(())
    }

    fn capture_frame(&mut self, now: Timestamp) -> Result<Frame, CaptureError> {
        if QUIETA.load(Ordering::Relaxed) {
            return Err(CaptureError::WouldBlock);
        }
        self.fila = (self.fila + 4) % (FILAS - 720);
        let desde = self.fila * PASO;
        let mut data = self.texto[desde..desde + PASO * 720].to_vec();
        // El video: 480x360 que cambian enteros en cada imagen, con algo de grano.
        for (y, fila) in data.chunks_mut(PASO).skip(300).take(360).enumerate() {
            for (x, pixel) in fila[700 * 4..1_180 * 4].chunks_mut(4).enumerate() {
                self.azar = self
                    .azar
                    .wrapping_mul(1_664_525)
                    .wrapping_add(1_013_904_223);
                let luz = (x + y + self.fila * 2) % 256 / 2 + (self.azar >> 28) as usize;
                pixel[..3].fill(u8::try_from(luz).unwrap_or(255));
            }
        }
        let hora = Timestamp::now().0;
        for fila in data.chunks_mut(PASO).take(48) {
            for (bit, casilla) in fila.chunks_mut(80 * 4).enumerate() {
                casilla.fill(if hora >> bit & 1 == 1 { 255 } else { 0 });
            }
        }
        Ok(Frame {
            width: 1_280,
            height: 720,
            format: PixelFormat::Bgra8,
            stride: PASO,
            data,
            captured_at: now,
            monitor_index: 0,
        })
    }
}

/// Escribe cada orden de entrada en la salida en lugar de aplicarla.
///
/// Asi quien conduce la prueba ve que un gesto en el navegador llega hasta el
/// punto en que en Windows se llamaria a `SendInput`, ya validado y traducido a
/// coordenadas de pantalla.
struct EntradaEscrita;

/// Si se hace como Windows con un juego que no deja mover el raton desde fuera.
static SIN_RATON: AtomicBool = AtomicBool::new(false);

/// Lo que hace el equipo con los mandos, segun la ultima orden `mando`: `bien`, `falta` si
/// no puede crearlos, o `perdido` si lo crea y luego deja de admitirlo.
static MANDO: Mutex<String> = Mutex::new(String::new());

impl InjectorSource for EntradaEscrita {
    fn create(&self) -> Box<dyn InputInjector + Send> {
        Box::new(Self)
    }
}

impl InputInjector for EntradaEscrita {
    fn name(&self) -> &'static str {
        "escrita"
    }

    fn inject(&mut self, input: &ResolvedInput) -> InputResult<()> {
        let mando = MANDO.lock().unwrap_or_else(PoisonError::into_inner).clone();
        if matches!(
            (mando.as_str(), input),
            (
                "falta",
                ResolvedInput::ConnectGamepad {
                    connected: true,
                    ..
                }
            ) | ("perdido", ResolvedInput::Gamepad { .. })
        ) {
            return Err(InputError::SystemRejected("prueba".to_owned()));
        }
        if SIN_RATON.load(Ordering::Relaxed) {
            return Err(InputError::SystemRejected("prueba".to_owned()));
        }
        println!("ENTRADA {input:?}");
        Ok(())
    }

    fn release_all(&mut self) -> InputResult<()> {
        println!("ENTRADA soltar todo");
        Ok(())
    }
}

/// Lo que hay copiado en el equipo de pruebas.
static COPIADO: Mutex<Option<String>> = Mutex::new(None);

/// Un portapapeles en memoria que escribe en la salida lo que recibe.
struct PortapapelesEscrito;

impl Clipboard for PortapapelesEscrito {
    fn name(&self) -> &'static str {
        "escrito"
    }

    fn read_text(&mut self) -> ClipboardResult<String> {
        let copiado = COPIADO.lock().unwrap_or_else(PoisonError::into_inner);
        copiado.clone().ok_or(ClipboardError::Empty)
    }

    fn write_text(&mut self, text: &str) -> ClipboardResult<()> {
        check_text(text)?;
        println!("COPIADO {}", serde_json::json!(text));
        *COPIADO.lock().unwrap_or_else(PoisonError::into_inner) = Some(text.to_owned());
        Ok(())
    }

    fn probe(&mut self) -> ClipboardResult<bool> {
        Ok(self.read_text().is_ok())
    }
}

/// Lo que hace la salida de sonido, segun la ultima orden `sonido`.
static SONIDO: Mutex<String> = Mutex::new(String::new());

/// Un tono distinto en cada canal, al ritmo del reloj.
#[derive(Default)]
struct Tonos {
    desde: Option<Instant>,
    entregadas: u64,
}

impl AudioCapturer for Tonos {
    fn name(&self) -> &'static str {
        "tonos"
    }

    fn format(&self) -> AudioResult<AudioFormat> {
        Ok(AudioFormat::STEREO_48K)
    }

    fn start(&mut self) -> AudioResult<()> {
        self.stop()?;
        let mut orden = SONIDO.lock().unwrap_or_else(PoisonError::into_inner);
        if *orden == "falta" {
            return Err(AudioError::NoOutputDevice);
        }
        if *orden == "cambia" {
            "suena".clone_into(&mut orden);
        }
        println!("SONIDO empieza");
        self.desde = Some(Instant::now());
        self.entregadas = 0;
        Ok(())
    }

    fn stop(&mut self) -> AudioResult<()> {
        if self.desde.take().is_some() {
            println!("SONIDO para");
        }
        Ok(())
    }

    fn read(&mut self, now: Timestamp) -> AudioResult<AudioBuffer> {
        let desde = self.desde.ok_or(AudioError::NoOutputDevice)?;
        let hasta = u64::try_from(desde.elapsed().as_millis() / 10 * 480).unwrap_or(0);
        let nuevas = self.entregadas..hasta;
        if nuevas.is_empty() {
            return Err(AudioError::WouldBlock);
        }
        self.entregadas = hasta;
        match SONIDO
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .as_str()
        {
            "suena" => {}
            "cambia" | "falta" => return Err(AudioError::DeviceChanged),
            _ => return Err(AudioError::WouldBlock),
        }
        let data = nuevas
            .flat_map(|n| {
                [440.0, 1_000.0].map(|hz| {
                    let fase = std::f64::consts::TAU * hz * (n % 48_000) as f64 / 48_000.0;
                    (fase.sin() * 8_000.0) as i16
                })
            })
            .flat_map(i16::to_le_bytes)
            .collect();
        Ok(AudioBuffer {
            format: AudioFormat::STEREO_48K,
            data,
            captured_at: now,
        })
    }
}

type Servicio = Arc<Mutex<HostService>>;

/// Escribe en la salida lo que en el producto saldria en pantalla.
async fn ensenar(servicio: Servicio, puerta: SessionDoor) {
    let mut pidiendo = None;
    let mut llamando = None;
    loop {
        let ahora = Timestamp::now();
        let pide = servicio
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .pending_pairing(ahora);
        if pide != pidiendo {
            if let Some(p) = &pide {
                println!("PIDE {} {}", p.fingerprint, p.fingerprint_full);
            }
            pidiendo = pide;
        }
        let llama = puerta.caller(ahora);
        if llama != llamando {
            if let Some(quien) = &llama {
                println!("LLAMA {}", quien.name);
            }
            llamando = llama;
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
}

/// Hace lo que en el producto haria una persona en el panel.
fn atender_ordenes(
    servicio: &Servicio,
    puerta: &SessionDoor,
    corte: &SessionCut,
    en_curso: &Mutex<Option<SessionId>>,
) {
    for linea in std::io::stdin().lines().map_while(Result::ok) {
        let ahora = Timestamp::now();
        let mut host = servicio.lock().unwrap_or_else(PoisonError::into_inner);
        match linea.split_once(' ').unwrap_or((&linea, "")) {
            ("emparejar", modo) => {
                let enlace = host
                    .open_pairing(PermissionSet::standard(), modo == "desatendido", ahora)
                    .and_then(|_| host.pairing_link(ahora));
                match enlace {
                    Ok(enlace) => println!("ENLACE {enlace}"),
                    Err(error) => eprintln!("[ordenes] {error}"),
                }
            }
            ("autorizar", huella) => {
                if let Err(error) = host.approve_pairing(huella, ahora) {
                    eprintln!("[ordenes] {error}");
                }
            }
            ("no-coincide", _) => {
                host.refuse_pairing();
            }
            ("aceptar" | "rechazar", _) => {
                if let Some(quien) = puerta.caller(ahora) {
                    puerta.answer(quien.session_id, linea == "aceptar", ahora);
                }
            }
            ("cortar", _) => {
                if let Some(sesion) = *en_curso.lock().unwrap_or_else(PoisonError::into_inner) {
                    corte.cut(sesion);
                }
            }
            ("mando", como) => {
                como.clone_into(&mut MANDO.lock().unwrap_or_else(PoisonError::into_inner));
            }
            ("solo-ver", _) => {
                for dispositivo in host.list_devices().unwrap_or_default() {
                    let quedan = PermissionSet::view_only();
                    if let Err(error) = host.set_device_permissions(dispositivo.info.id, quedan) {
                        eprintln!("[ordenes] {error}");
                    }
                }
            }
            ("raton", como) => SIN_RATON.store(como == "no", Ordering::Relaxed),
            ("pantallas", cuales) => {
                *PANTALLAS.lock().unwrap_or_else(PoisonError::into_inner) = pantallas(cuales);
            }
            ("compartir", carpetas) => {
                let carpetas: Vec<(String, String)> =
                    serde_json::from_str(carpetas).unwrap_or_default();
                let carpetas: Vec<_> = carpetas
                    .into_iter()
                    .map(|(nombre, ruta)| SharedRoot::read_only(nombre, ruta))
                    .collect();
                if let Err(error) = host.set_shared_roots(&carpetas) {
                    eprintln!("[ordenes] {error}");
                }
            }
            ("copiar", texto) => match serde_json::from_str(texto) {
                Ok(texto) => *COPIADO.lock().unwrap_or_else(PoisonError::into_inner) = texto,
                Err(error) => eprintln!("[ordenes] {error}"),
            },
            ("solo-ver-y-tocar", _) => {
                let quedan = [
                    Permission::ViewScreen,
                    Permission::ControlPointer,
                    Permission::ControlKeyboard,
                ];
                for dispositivo in host.list_devices().unwrap_or_default() {
                    let quedan = PermissionSet::from_iter(quedan);
                    if let Err(error) = host.set_device_permissions(dispositivo.info.id, quedan) {
                        eprintln!("[ordenes] {error}");
                    }
                }
            }
            ("sonido", como) => {
                como.clone_into(&mut SONIDO.lock().unwrap_or_else(PoisonError::into_inner));
            }
            ("quieta", _) => QUIETA.store(true, Ordering::Relaxed),
            ("mover", _) => QUIETA.store(false, Ordering::Relaxed),
            ("revocar", _) => {
                for dispositivo in host.list_devices().unwrap_or_default() {
                    if let Err(error) = host.revoke_device(dispositivo.info.id, ahora) {
                        eprintln!("[ordenes] {error}");
                    }
                }
            }
            otra => eprintln!("[ordenes] no entiendo {otra:?}"),
        }
    }
}

#[tokio::main]
async fn main() {
    tracing_subscriber::fmt()
        .with_env_filter(
            tracing_subscriber::EnvFilter::try_from_default_env()
                .unwrap_or_else(|_| tracing_subscriber::EnvFilter::new("warn,nexus=info")),
        )
        .with_writer(std::io::stderr)
        .init();

    // Con `NEXUS_PRUEBAS_SERVIDOR` se usa un servidor que ya esta en marcha, con
    // la identidad guardada en `NEXUS_PRUEBAS_DATOS`: es el montaje de casa. Sin
    // el, todo es efimero.
    let casa = std::env::var("NEXUS_PRUEBAS_SERVIDOR").ok();
    let (url, service, testigo) = if let Some(url) = casa {
        let datos = std::env::var_os("NEXUS_PRUEBAS_DATOS").expect("falta NEXUS_PRUEBAS_DATOS");
        let service = HostService::open(std::path::Path::new(&datos)).expect("el servicio se abre");
        let nombre = std::env::var("NEXUS_PRUEBAS_NOMBRE").ok();
        service
            .set_network_exposure(if nombre.is_some() { 51820 } else { 0 }, nombre.as_deref())
            .expect("guarda como se expone");
        (url, service, std::env::var("NEXUS_PRUEBAS_TESTIGO").ok())
    } else {
        // El servicio del host tal como lo abre el producto, con la base de
        // datos en memoria. No hay nadie emparejado.
        let service = HostService::open_ephemeral(DeviceIdentity::generate(DeviceId::new()))
            .expect("el servicio en memoria se abre");
        (servidor_propio().await, service, Some(TESTIGO.to_owned()))
    };
    service
        .set_signaling_url(&url)
        .expect("un servidor en esta misma maquina se admite");
    let host_id = service.device_id();
    let (udp_port, public_endpoint) = service.network_exposure().expect("lee la red");
    let identity = service.duplicate_identity().expect("la misma identidad");
    let clave_del_host = service.public_key().to_hex();
    let servicio: Servicio = Arc::new(Mutex::new(service));
    let registro = Arc::new(StoreLookup::new(Arc::clone(&servicio)));
    let puerta = SessionDoor::new();
    let corte = SessionCut::new();
    let en_curso = Arc::new(Mutex::new(None));

    tokio::spawn(ensenar(Arc::clone(&servicio), puerta.clone()));
    {
        let (servicio, puerta) = (Arc::clone(&servicio), puerta.clone());
        let (corte, en_curso) = (corte.clone(), Arc::clone(&en_curso));
        std::thread::spawn(move || atender_ordenes(&servicio, &puerta, &corte, &en_curso));
    }

    let (eventos, mut recibe) = tokio::sync::mpsc::channel(64);
    tokio::spawn(async move {
        while let Some(evento) = recibe.recv().await {
            if let RuntimeEvent::SessionStarted { session_id, .. } = evento {
                *en_curso.lock().unwrap_or_else(PoisonError::into_inner) = Some(session_id);
            }
            eprintln!("[host] {evento:?}");
        }
    });

    let runtime = HostRuntime::new(
        RuntimeConfig {
            url: url.clone(),
            device: DeviceInfo {
                id: host_id,
                display_name: "PC de pruebas".to_owned(),
                platform: DevicePlatform::Linux,
                role: DeviceRole::Host,
                os_version: std::env::consts::OS.to_owned(),
                app_version: env!("CARGO_PKG_VERSION").to_owned(),
            },
            enrollment_token: testigo,
            monitors: pantalla(),
            udp_port,
            // Por omision sin reescritura de direccion: el navegador esta en esta
            // misma maquina y los candidatos reales le sirven.
            public_endpoint,
            shared_roots: Vec::new(),
        },
        identity,
        Arc::clone(&registro) as _,
        escritorio(),
        eventos,
    )
    .with_pairing(registro)
    .with_door(puerta)
    .with_cut(corte);

    // Una linea, para que quien lo arranque sepa a donde conectarse.
    println!(
        "{}",
        serde_json::json!({
            "url": url,
            "host_id": host_id.to_string(),
            "clave": clave_del_host,
        })
    );

    runtime.run(std::future::pending()).await;
}

/// El servidor de senalizacion de verdad, en un puerto libre.
async fn servidor_propio() -> String {
    let config = Config::from_lookup(|name| match name {
        "NEXUS_PUBLIC_URL" => Some("ws://127.0.0.1/v1/signaling".to_owned()),
        "NEXUS_TURN_SHARED_SECRET" => Some("secreto-de-turn-del-host-de-pruebas".to_owned()),
        "NEXUS_TURN_URLS" => Some("turn:127.0.0.1:3478".to_owned()),
        "NEXUS_STUN_URLS" => Some("stun:127.0.0.1:3478".to_owned()),
        "NEXUS_HOST_ENROLLMENT_TOKEN" => Some(TESTIGO.to_owned()),
        _ => None,
    })
    .expect("la configuracion del servidor de pruebas es valida");

    let state = Arc::new(AppState::new(config));
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0")
        .await
        .expect("un puerto libre en la maquina local");
    let address = listener.local_addr().expect("direccion de escucha");
    let servido = Arc::clone(&state);
    tokio::spawn(async move {
        let _ = nexus_signaling::serve(listener, servido, std::future::pending()).await;
    });

    format!("ws://{address}/v1/signaling")
}
