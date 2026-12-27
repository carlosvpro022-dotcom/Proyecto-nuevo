//! Informe completo de lo que este equipo puede hacer, en un solo comando.
//!
//! ```bash
//! cargo run -p nexus-windows-host --example diagnostico
//! ```
//!
//! Comprueba lo mismo que la pantalla *Escritorio remoto* del panel, pero sin
//! necesitar que la ventana llegue a abrirse. Eso importa: el panel es una
//! aplicacion Tauri, y si falla al compilar o al arrancar la interfaz, la
//! informacion que haria falta para arreglarlo se queda dentro. Esto es un
//! binario normal que escribe en la consola.
//!
//! No toca nada: solo mira y cuenta. No escribe en el disco, no abre el
//! portapapeles, no apaga nada y no se conecta a ningun servidor. Durante tres
//! segundos captura la pantalla y la codifica como en una sesion, pero **la
//! imagen no sale de la memoria**: del informe solo salen medidas.
//!
//! La salida esta pensada para copiarse entera y pegarse tal cual.

use std::io::IsTerminal as _;
use std::time::{Duration, Instant};

use nexus_capture::error::CaptureError;
use nexus_core::{QualityPreset, QualityProfile, Timestamp};
use nexus_windows_host::commands::FeatureState;
use nexus_windows_host::host::EngineCheck;
use nexus_windows_host::screen::{CapturerSource as _, PlatformCapturers, ScreenPump, Step};

/// Cuanto se captura para medir.
const MUESTRA: Duration = Duration::from_secs(3);

/// Construye una comprobacion correcta.
fn ok(detail: impl Into<String>) -> EngineCheck {
    EngineCheck {
        working: true,
        detail: detail.into(),
    }
}

/// Construye una comprobacion fallida.
fn falla(detail: impl Into<String>) -> EngineCheck {
    EngineCheck {
        working: false,
        detail: detail.into(),
    }
}

/// Ancho de la etiqueta de cada linea, para que todo quede alineado.
const ETIQUETA: usize = 26;

fn main() {
    titulo("NEXUS REMOTE · diagnostico de este equipo");
    sistema();
    let monitores = motor();
    pantallas(&monitores);
    if let Ok(layout) = &monitores
        && let Some(principal) = layout.primary()
    {
        captura_real(principal.index);
        envio_real(principal.index);
    }
    proyecto();
    titulo("Fin del informe. Copielo entero.");

    // Con doble clic la ventana se cerraria sin dar tiempo a leer nada.
    if cfg!(windows) && std::io::stdin().is_terminal() {
        println!("\nPulse Intro para cerrar.");
        let _ = std::io::stdin().read_line(&mut String::new());
    }
}

/// Captura una imagen de verdad y dice como es, sin ensenarla.
fn captura_real(monitor: u8) {
    seccion("Captura real de la pantalla principal");
    let inicio = Instant::now();
    let resultado = PlatformCapturers.create().and_then(|mut capturador| {
        capturador.select_monitor(monitor)?;
        loop {
            match capturador.capture_frame(Timestamp::now()) {
                Err(CaptureError::WouldBlock) if inicio.elapsed() < MUESTRA => {
                    std::thread::sleep(Duration::from_millis(5));
                }
                otro => return otro,
            }
        }
    });
    comprobacion(
        "Una imagen",
        &match resultado {
            Ok(imagen) => {
                let (min, max) = imagen
                    .data
                    .as_chunks::<4>()
                    .0
                    .iter()
                    .flat_map(|p| &p[..3])
                    .fold((u8::MAX, 0), |(min, max), &v| (min.min(v), max.max(v)));
                let detalle = format!(
                    "{}x{} en {} ms, valores de {min} a {max}",
                    imagen.width,
                    imagen.height,
                    inicio.elapsed().as_millis()
                );
                // Una captura que no funciona suele devolver negro, no un error.
                if max == min {
                    falla(format!("{detalle}: la imagen es de un solo color"))
                } else {
                    ok(detalle)
                }
            }
            Err(error) => falla(error.to_string()),
        },
    );
}

/// Captura y codifica como en una sesion, y dice a que ritmo.
fn envio_real(monitor: u8) {
    let perfil = QualityProfile::from_preset(QualityPreset::Equilibrado);
    let bombeo = PlatformCapturers
        .create()
        .and_then(|capturador| ScreenPump::new(capturador, monitor, &perfil));
    let mut bombeo = match bombeo {
        Ok(bombeo) => bombeo,
        Err(error) => return comprobacion("Como en una sesion", &falla(error.to_string())),
    };

    let inicio = Instant::now();
    let mut ocupado = Duration::ZERO;
    let (mut fotogramas, mut bytes) = (0_u32, 0_usize);
    let mut rotura = None;
    while inicio.elapsed() < MUESTRA {
        // Se pide uno completo sin parar para que una pantalla quieta tambien
        // de algo que medir.
        bombeo.request_keyframe();
        let vuelta = Instant::now();
        let ms = u64::try_from(inicio.elapsed().as_millis()).unwrap_or(u64::MAX);
        match bombeo.step(Timestamp(ms)) {
            Step::Send(fotograma) => {
                ocupado += vuelta.elapsed();
                fotogramas += 1;
                bytes += fotograma.data.len();
            }
            Step::Wait(espera) => std::thread::sleep(espera),
            Step::Stop { detail } => {
                rotura = Some(detail);
                break;
            }
        }
    }
    comprobacion(
        "Como en una sesion",
        &match (rotura, ocupado.checked_div(fotogramas)) {
            (Some(detalle), _) => falla(detalle),
            (None, None) => falla("ni un fotograma en tres segundos"),
            (None, Some(media)) => ok(format!(
                "{fotogramas} fotogramas, {} KiB, {} ms cada uno",
                bytes / 1024,
                media.as_millis()
            )),
        },
    );
}

/// Datos del equipo y de esta compilacion.
fn sistema() {
    seccion("Sistema");
    let estado = nexus_windows_host::system::read_status();
    dato("Sistema operativo", &estado.os_description);
    dato("Compilado para", std::env::consts::OS);
    dato("Nombre del equipo", &estado.hostname);
    dato("Nucleos logicos", &estado.cpu_cores.to_string());
    dato(
        "Memoria",
        &format!(
            "{} MiB de {} MiB libres",
            estado.memory_available_mib, estado.memory_total_mib
        ),
    );
    dato(
        "Sesion bloqueada",
        match estado.session_locked {
            Some(true) => "si",
            Some(false) => "no",
            // Es la respuesta honesta mientras no se implemente la deteccion.
            None => "no se sabe (sin implementar)",
        },
    );
    dato("Version", env!("CARGO_PKG_VERSION"));
    dato(
        "Version del protocolo",
        &nexus_core::PROTOCOL_VERSION.to_string(),
    );
}

/// Lo que este equipo puede hacer ahora mismo. Devuelve los monitores para no
/// enumerarlos dos veces.
fn motor() -> nexus_capture::CaptureResult<nexus_core::monitor::MonitorLayout> {
    seccion("Motor: lo que este equipo puede hacer ahora mismo");
    let monitores = nexus_capture::enumerate_monitors();
    comprobacion(
        "Captura de pantalla",
        &match &monitores {
            Ok(layout) if layout.is_empty() => falla("el sistema no reporto ninguna pantalla"),
            Ok(layout) => ok(format!("{} pantalla(s)", layout.len())),
            Err(error) => falla(error.to_string()),
        },
    );
    comprobacion(
        "Raton y teclado",
        &match nexus_input::default_injector() {
            Ok(injector) if injector.name() == "unsupported" => {
                falla(format!("sin backend en {}", std::env::consts::OS))
            }
            Ok(injector) => ok(format!("backend {}", injector.name())),
            Err(error) => falla(error.to_string()),
        },
    );
    comprobacion(
        "Portapapeles",
        // Sin abrirlo y sin leer su contenido: solo si responde.
        &match nexus_clipboard::default_clipboard().probe() {
            Ok(true) => ok("responde, y ahora tiene texto".to_owned()),
            Ok(false) => ok("responde, y ahora no tiene texto".to_owned()),
            Err(error) => falla(error.to_string()),
        },
    );
    comprobacion(
        "Apagar y reiniciar",
        // Comprueba el privilegio y lo vuelve a quitar. No apaga nada.
        &match nexus_power::default_power().probe() {
            Ok(()) => ok("esta cuenta puede apagar el equipo".to_owned()),
            Err(error) => falla(error.to_string()),
        },
    );
    comprobacion("Cifrado de la clave", &{
        let vault = nexus_keyvault::default_vault();
        let secreto = [7_u8; 32];
        let vuelta = vault.seal(&secreto).and_then(|s| vault.unseal(&s));
        if vault.protects_at_rest() {
            match vuelta {
                Ok(leido) if leido.as_slice() == secreto => {
                    ok(format!("almacen {}, cifra y descifra", vault.name()))
                }
                Ok(_) => falla(format!("almacen {}: devolvio otra cosa", vault.name())),
                Err(error) => falla(format!("almacen {}: {error}", vault.name())),
            }
        } else {
            falla(format!(
                "almacen {}: la clave quedaria sin cifrar",
                vault.name()
            ))
        }
    });

    monitores
}

/// Detalle de cada pantalla, que es donde se ve si la escala cuadra.
fn pantallas(monitores: &nexus_capture::CaptureResult<nexus_core::monitor::MonitorLayout>) {
    seccion("Pantallas detectadas");
    match monitores {
        Ok(layout) if layout.is_empty() => {
            println!("  Ninguna.");
        }
        Ok(layout) => {
            for m in &layout.0 {
                println!(
                    "  [{}] {:<22} {}x{} en ({}, {})  escala {} %  {}{}",
                    m.index,
                    recortar(&m.name, 22),
                    m.width,
                    m.height,
                    m.origin_x,
                    m.origin_y,
                    m.scale_percent,
                    m.refresh_hz.map_or_else(
                        || "refresco desconocido".to_owned(),
                        |hz| format!("{hz} Hz")
                    ),
                    if m.is_primary { "  (principal)" } else { "" }
                );
            }
            println!();
            println!("  Compruebe que la escala coincide con la de Windows: las");
            println!("  coordenadas del raton se calculan con ese numero.");
        }
        Err(error) => println!("  No se pudieron enumerar: {error}"),
    }
}

/// Lo que el propio programa declara sobre su estado.
fn proyecto() {
    seccion("Estado del proyecto, segun el propio programa");
    let matriz = nexus_windows_host::commands::feature_matrix();
    let probadas = matriz
        .iter()
        .filter(|f| f.state == FeatureState::Working)
        .count();
    let sin_probar = matriz
        .iter()
        .filter(|f| f.state == FeatureState::Unverified)
        .count();
    let pendientes = matriz
        .iter()
        .filter(|f| f.state == FeatureState::Pending)
        .count();
    dato(
        "Funciones",
        &format!(
            "{probadas} probadas, {sin_probar} sin ejecutar en Windows, {pendientes} pendientes"
        ),
    );
    println!();
    for f in &matriz {
        let marca = match f.state {
            FeatureState::Working => "[probado]   ",
            FeatureState::Unverified => "[sin probar]",
            FeatureState::Pending => "[pendiente] ",
        };
        println!("  {marca} E{}  {}", f.stage, f.label);
    }
}

fn titulo(texto: &str) {
    println!();
    println!("{}", "=".repeat(72));
    println!("  {texto}");
    println!("{}", "=".repeat(72));
}

fn seccion(texto: &str) {
    println!();
    println!(
        "-- {texto} {}",
        "-".repeat(68_usize.saturating_sub(texto.len()))
    );
}

fn dato(etiqueta: &str, valor: &str) {
    println!("  {etiqueta:<ETIQUETA$}  {valor}");
}

fn comprobacion(etiqueta: &str, check: &EngineCheck) {
    let marca = if check.working { "OK  " } else { "FALLA" };
    println!("  {marca} {etiqueta:<ETIQUETA$}  {}", check.detail);
}

/// Recorta un nombre largo para que la tabla no se desmonte.
fn recortar(texto: &str, ancho: usize) -> String {
    if texto.chars().count() <= ancho {
        return texto.to_owned();
    }
    texto
        .chars()
        .take(ancho.saturating_sub(1))
        .collect::<String>()
        + "…"
}
