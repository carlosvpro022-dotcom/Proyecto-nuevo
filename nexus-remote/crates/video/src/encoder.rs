//! Codificador de pantalla a H.264.
//!
//! ## Que entra y que sale
//!
//! Entra un fotograma tal como lo entrega la captura: BGRA, con relleno al
//! final de cada fila. Sale un trozo de flujo H.264 listo para escribir en la
//! pista de video de la sesion.
//!
//! ## Por que H.264 y por que de perfil base
//!
//! Lo elige el otro extremo, no este. Un iPhone y un iPad decodifican H.264
//! de perfil base por hardware, y eso es la diferencia entre una hora de uso y
//! media hora de bateria. Cualquier codec mas moderno y mas eficiente que no
//! tuviera decodificacion por hardware en el dispositivo saldria perdiendo.
//!
//! ## Modo de contenido de pantalla
//!
//! El codificador se configura en modo pantalla y no en modo camara. Son dos
//! problemas distintos: una camara entrega ruido y movimiento continuo, y una
//! pantalla entrega zonas enormes que no cambian en absoluto separadas por
//! bordes muy nitidos. El modo pantalla aprovecha lo primero y no emborrona lo
//! segundo, que es justo lo que hace falta para leer texto.
//!
//! ## Los fotogramas completos
//!
//! Un fotograma completo es caro —puede ocupar veinte veces mas que uno
//! normal— pero es el unico que se puede decodificar sin nada anterior. Hace
//! falta uno al empezar la sesion y cada vez que el otro extremo pierde el
//! hilo. [`Encoder::request_keyframe`] los pide; el codificador tambien los
//! inserta solo de vez en cuando por si un aviso se pierde.

use nexus_capture::frame::Frame;
use nexus_core::QualityProfile;
use openh264::encoder::{
    BitRate, Encoder as OpenEncoder, EncoderConfig, FrameRate, FrameType, IntraFramePeriod,
    Profile, QpRange, RateControlMode, SpsPpsStrategy, UsageType,
};
use openh264::formats::{BgraSliceU8, YUVBuffer};
use openh264_sys2::{
    ENCODER_OPTION_BITRATE, ENCODER_OPTION_MAX_BITRATE, SBitrateInfo, SPATIAL_LAYER_0,
};

use crate::error::{VideoError, VideoResult};
use crate::scale;

/// Un fotograma ya codificado, listo para la pista de video.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct EncodedFrame {
    /// Flujo H.264 en Annex B, con sus codigos de inicio.
    pub data: Vec<u8>,
    /// Si se puede decodificar sin nada anterior.
    pub keyframe: bool,
    /// Ancho con el que se codifico, ya escalado.
    pub width: usize,
    /// Alto con el que se codifico.
    pub height: usize,
}

/// Por debajo de esta tasa manda que se mueva, no que sea nitido.
///
/// El modo pantalla es el mas nitido, pero en cuanto algo cambia mucho empieza de
/// nuevo con un fotograma completo, y eso no se le puede quitar. Con poca red cada
/// completo tarda tanto en pasar que el siguiente tambien es otra escena: medido con
/// 900 kbps, de 180 imagenes salian 15, casi todas completas. En modo camara, 159.
const TASA_JUSTA_KBPS: u32 = 1_800;
/// Tasa con la que se vuelve al modo pantalla. Mas alta, para no ir y venir.
const TASA_DE_SOBRA_KBPS: u32 = 2_700;
/// Cada cuantos segundos sale un fotograma completo sin que nadie lo pida.
///
/// Quien lo necesita lo pide, y lo repite si no llega. Este es por si acaso, y con
/// poca red cada uno detiene la imagen medio segundo.
pub(crate) const ENTRE_COMPLETOS_S: u32 = 10;

/// Convierte fotogramas capturados en flujo H.264.
pub trait Encoder: Send {
    /// Nombre estable del codificador, para registros y para el panel.
    fn name(&self) -> &str;

    /// Codifica un fotograma.
    ///
    /// Devuelve `None` cuando el codificador decide no emitir nada para este
    /// fotograma, que es lo normal si la pantalla no ha cambiado: no enviar
    /// nada es la mejor compresion posible.
    ///
    /// # Errors
    ///
    /// - [`VideoError::UnsupportedFormat`] si el fotograma es planar.
    /// - [`VideoError::MalformedFrame`] si no cuadra con sus metadatos.
    /// - [`VideoError::Codec`] si la biblioteca rechaza la operacion.
    fn encode(&mut self, frame: &Frame) -> VideoResult<Option<EncodedFrame>>;

    /// Pide que el siguiente fotograma sea completo.
    ///
    /// Se llama al abrir una sesion y cuando el otro extremo avisa de que
    /// perdio el hilo.
    fn request_keyframe(&mut self);

    /// Cambia la tasa de bits sin empezar de nuevo.
    ///
    /// Devuelve si se pudo. Si no, hay que preparar otro codificador, que cuesta un
    /// fotograma completo: justo lo que menos conviene cuando la red va justa.
    fn set_bitrate(&mut self, kbps: u32) -> bool;
}

/// Codificador por software, el mismo en todas las plataformas.
///
/// Funciona en cualquier equipo sin depender del hardware. Es la alternativa
/// cuando no hay codificador en la tarjeta grafica o cuando deja de contestar
/// (ver [`crate::fallback`]).
pub struct OpenH264Encoder {
    encoder: OpenEncoder,
    scale_percent: u8,
    size: (usize, usize),
    force_next: bool,
    /// Si se preparo para poca red. Ver [`TASA_JUSTA_KBPS`].
    red_justa: bool,
    /// Tasa con la que esta codificando.
    kbps: u32,
}

impl std::fmt::Debug for OpenH264Encoder {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("OpenH264Encoder")
            .field("size", &self.size)
            .field("scale_percent", &self.scale_percent)
            .finish_non_exhaustive()
    }
}

/// Hilos que se le dejan a la biblioteca para codificar.
///
/// La mitad de los nucleos, nunca mas de cuatro y nunca menos de uno.
///
/// El motivo no es el rendimiento del codificador, es el del PC: este programa
/// corre en el ordenador de alguien, que puede estar usandolo o teniendolo
/// ocupado en otra cosa. Dejarle la maquina entera al video haria que la sesion
/// remota estropease justo lo que viene a controlar. Por arriba se corta en
/// cuatro porque a partir de ahi openh264 reparte el fotograma en mas trozos
/// (`slices`) y eso comprime algo peor sin ir mucho mas rapido.
fn encoding_threads() -> u16 {
    let nucleos = std::thread::available_parallelism().map_or(1, std::num::NonZero::get);
    u16::try_from(nucleos / 2).unwrap_or(u16::MAX).clamp(1, 4)
}

impl OpenH264Encoder {
    /// Prepara el codificador para una pantalla y un perfil de calidad.
    ///
    /// Las dimensiones son las de la pantalla **antes** de escalar: la escala
    /// sale del perfil.
    ///
    /// # Errors
    ///
    /// - [`VideoError::BadDimensions`] si la pantalla es de tamano nulo.
    /// - [`VideoError::Codec`] si la biblioteca no arranca.
    pub fn new(width: u32, height: u32, profile: &QualityProfile) -> VideoResult<Self> {
        if width == 0 || height == 0 {
            return Err(VideoError::BadDimensions {
                reason: format!("{width}x{height}"),
            });
        }

        let (ancho, alto) = scale::target_size(width, height, profile.scale_percent);
        let red_justa = profile.target_bitrate_kbps < TASA_JUSTA_KBPS;
        let (uso, compresion) = if red_justa {
            (UsageType::CameraVideoRealTime, QpRange::new(38, 51))
        } else {
            // Zonas quietas enormes y bordes nitidos.
            (UsageType::ScreenContentRealTime, QpRange::new(26, 51))
        };
        let config = EncoderConfig::new()
            .usage_type(uso)
            // Sin decirlo, en modo pantalla no comprime mas alla de 35 y se pasa de la
            // tasa.
            .qp(compresion)
            // Perfil base: el que decodifica un iPhone por hardware.
            .profile(Profile::Baseline)
            .bitrate(BitRate::from_bps(
                profile.target_bitrate_kbps.saturating_mul(1_000),
            ))
            .max_frame_rate(FrameRate::from_hz(f32::from(profile.target_fps)))
            // Ritmo constante: lo que importa es no pasarse del ancho de
            // banda, no que todos los fotogramas tengan la misma calidad.
            .rate_control_mode(RateControlMode::Bitrate)
            // Saltarse fotogramas antes que pasarse del limite. En una
            // pantalla, perder un fotograma se nota menos que la pausa que
            // provoca saturar la conexion.
            .skip_frames(true)
            // Repetir la cabecera en cada fotograma completo: quien se
            // conecte a mitad podra empezar a decodificar sin pedirla.
            .sps_pps_strategy(SpsPpsStrategy::IncreasingId)
            // Un fotograma completo cada pocos segundos, por si un aviso de
            // que hace falta se pierde por el camino.
            // Las dos siguientes no valen para contenido de pantalla y la
            // biblioteca las apaga sola quejandose. Se apagan aqui para que
            // la eleccion sea explicita y el registro no se llene de avisos.
            .adaptive_quantization(false)
            .background_detection(false)
            // En modo pantalla la biblioteca lo enciende igual, y avisa si no se pide.
            .scene_change_detect(!red_justa)
            // Cuantos hilos usa la biblioteca para codificar. Esto **hay que
            // decirlo**: sin decirlo, openh264 coge todos los nucleos que
            // encuentra, y un escritorio remoto que acapara el PC entero es lo
            // contrario de lo que se quiere.
            .num_threads(encoding_threads())
            .intra_frame_period(IntraFramePeriod::from_num_frames(
                u32::from(profile.target_fps)
                    .saturating_mul(ENTRE_COMPLETOS_S)
                    .max(1),
            ));

        let encoder = OpenEncoder::with_api_config(openh264::OpenH264API::from_source(), config)
            .map_err(|e| VideoError::Codec(e.to_string()))?;

        Ok(Self {
            encoder,
            scale_percent: profile.scale_percent,
            size: (ancho, alto),
            force_next: true,
            red_justa,
            kbps: profile.target_bitrate_kbps,
        })
    }

    /// Tamano con el que se esta codificando, ya escalado.
    #[must_use]
    pub const fn size(&self) -> (usize, usize) {
        self.size
    }
}

impl Encoder for OpenH264Encoder {
    fn name(&self) -> &'static str {
        "openh264"
    }

    fn encode(&mut self, frame: &Frame) -> VideoResult<Option<EncodedFrame>> {
        let (bgra, (ancho, alto)) = scale::view(frame, self.scale_percent)?;
        if (ancho, alto) != self.size {
            // La pantalla cambio de resolucion a mitad de sesion. Rehacer el
            // codificador es trabajo de quien lo usa, que tambien tiene que
            // avisar al otro extremo: aqui se dice y no se adivina.
            return Err(VideoError::BadDimensions {
                reason: format!(
                    "el fotograma mide {}x{} y el codificador se preparo para {}x{}",
                    ancho, alto, self.size.0, self.size.1
                ),
            });
        }

        if self.force_next {
            self.encoder.force_intra_frame();
        }

        // `from_bgra8_source` y no `from_rgb_source`: esta ultima pregunta pixel a
        // pixel en coma flotante y tarda veinte veces mas.
        let yuv = YUVBuffer::from_bgra8_source(BgraSliceU8::new(&bgra, (ancho, alto)));
        let salida = self
            .encoder
            .encode(&yuv)
            .map_err(|e| VideoError::Codec(e.to_string()))?;

        // `Skip` es el codificador diciendo que no hacia falta enviar nada.
        if salida.frame_type() == FrameType::Skip {
            return Ok(None);
        }

        let data = salida.to_vec();
        if data.is_empty() {
            return Ok(None);
        }

        // La peticion se da por atendida cuando el fotograma completo sale de
        // verdad. Si el codificador se salto este para no pasarse de tasa, lo
        // pedido sigue pendiente para el siguiente.
        let keyframe = matches!(salida.frame_type(), FrameType::IDR | FrameType::I);
        if keyframe {
            self.force_next = false;
        }

        Ok(Some(EncodedFrame {
            data,
            keyframe,
            width: ancho,
            height: alto,
        }))
    }

    fn request_keyframe(&mut self) {
        self.force_next = true;
    }

    #[allow(unsafe_code)] // La biblioteca no ofrece otra forma de hacerlo.
    fn set_bitrate(&mut self, kbps: u32) -> bool {
        let otro_modo = if self.red_justa {
            kbps >= TASA_DE_SOBRA_KBPS
        } else {
            kbps < TASA_JUSTA_KBPS
        };
        if otro_modo {
            return false;
        }
        let bps = i32::try_from(kbps.saturating_mul(1_000)).unwrap_or(i32::MAX);
        let mut poner = |opcion| {
            let mut tasa = SBitrateInfo {
                iLayer: SPATIAL_LAYER_0,
                iBitrate: bps,
            };
            // SEGURIDAD: el codificador esta vivo mientras lo este `self`, y estas
            // opciones leen un `SBitrateInfo` que solo tiene que vivir durante la
            // llamada. Antes de la primera imagen la biblioteca las rechaza, y
            // entonces se contesta que no.
            unsafe {
                self.encoder
                    .raw_api()
                    .set_option(opcion, (&raw mut tasa).cast())
                    == 0
            }
        };
        // Hay una tasa y un maximo, que al abrir se pone igual. Al subir va antes el
        // maximo: la biblioteca rechaza una tasa que lo supere.
        let orden = if self.kbps < kbps {
            [ENCODER_OPTION_MAX_BITRATE, ENCODER_OPTION_BITRATE]
        } else {
            [ENCODER_OPTION_BITRATE, ENCODER_OPTION_MAX_BITRATE]
        };
        let admitida = orden.into_iter().all(&mut poner);
        if admitida {
            self.kbps = kbps;
        }
        admitida
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use nexus_capture::frame::PixelFormat;
    use nexus_core::{QualityPreset, Timestamp};
    use openh264::decoder::Decoder;
    use openh264::formats::YUVSource;

    const ANCHO: u32 = 320;
    const ALTO: u32 = 240;

    /// Perfil que no escala, para poder comparar pixel con pixel.
    fn perfil_sin_escala() -> QualityProfile {
        QualityProfile {
            scale_percent: 100,
            ..QualityProfile::from_preset(QualityPreset::Nitido)
        }
    }

    /// Una imagen con aspecto de pantalla: fondo claro, barra y bloques
    /// oscuros, que es lo que de verdad va a codificar este programa.
    fn pantalla(desplazamiento: u32) -> Frame {
        let stride = ANCHO as usize * 4;
        let mut data = vec![0_u8; stride * ALTO as usize];
        for y in 0..ALTO {
            for x in 0..ANCHO {
                let barra = y < 24;
                let bloque = (x + desplazamiento) % 64 < 20 && y > 60 && y < 180;
                let color: [u8; 4] = if barra {
                    [60, 50, 45, 255]
                } else if bloque {
                    [30, 30, 30, 255]
                } else {
                    [245, 245, 240, 255]
                };
                let p = y as usize * stride + x as usize * 4;
                data[p..p + 4].copy_from_slice(&color);
            }
        }
        Frame {
            width: ANCHO,
            height: ALTO,
            format: PixelFormat::Bgra8,
            stride,
            data,
            captured_at: Timestamp(0),
            monitor_index: 0,
        }
    }

    /// Decodifica un flujo y devuelve la imagen en RGB.
    fn decodificar(decoder: &mut Decoder, datos: &[u8]) -> Option<Vec<u8>> {
        let imagen = decoder
            .decode(datos)
            .expect("el flujo tiene que ser valido")?;
        let (w, h) = imagen.dimensions();
        let mut rgb = vec![0_u8; w * h * 3];
        imagen.write_rgb8(&mut rgb);
        Some(rgb)
    }

    /// Diferencia media por canal entre dos imagenes RGB del mismo tamano.
    fn diferencia(a: &[u8], b: &[u8]) -> f64 {
        assert_eq!(a.len(), b.len());
        let suma: u64 = a
            .iter()
            .zip(b)
            .map(|(x, y)| u64::from(x.abs_diff(*y)))
            .sum();
        suma as f64 / a.len() as f64
    }

    /// El fotograma de entrada, en RGB, para comparar con lo decodificado.
    fn como_rgb(frame: &Frame) -> Vec<u8> {
        let mut rgb = vec![0_u8; ANCHO as usize * ALTO as usize * 3];
        for y in 0..ALTO as usize {
            for x in 0..ANCHO as usize {
                let p = y * frame.stride + x * 4;
                let d = (y * ANCHO as usize + x) * 3;
                // BGRA de origen, RGB de destino.
                rgb[d] = frame.data[p + 2];
                rgb[d + 1] = frame.data[p + 1];
                rgb[d + 2] = frame.data[p];
            }
        }
        rgb
    }

    /// Hace falta una tarjeta grafica, y los equipos de integracion no tienen:
    /// se ejecuta a mano en un PC con `--ignored`.
    #[cfg(windows)]
    #[test]
    #[ignore = "necesita un PC con codificador en la tarjeta grafica"]
    fn la_tarjeta_grafica_entrega_lo_mismo_que_se_le_da() {
        use crate::platform::windows::MediaFoundationEncoder;

        let mut codificador = MediaFoundationEncoder::new(ANCHO, ALTO, &perfil_sin_escala())
            .expect("hay codificador en la tarjeta");
        println!("codificador: {}", codificador.name());
        let mut decoder = Decoder::new().expect("decodificador");

        for i in 0..90 {
            if i == 40 {
                codificador.request_keyframe();
            }
            let entrada = pantalla(i);
            let salida = codificador
                .encode(&entrada)
                .expect("codifica")
                .expect("una imagen por cada imagen");
            assert_eq!(salida.keyframe, i == 0 || i == 40, "fotograma {i}");
            if salida.keyframe {
                assert!(crate::annexb::contains(&salida.data, crate::annexb::SPS));
            }
            let vuelta = decodificar(&mut decoder, &salida.data).expect("se ve");
            let distancia = diferencia(&como_rgb(&entrada), &vuelta);
            assert!(distancia < 6.0, "fotograma {i}: difiere en {distancia}");
        }
    }

    /// Como la anterior, solo en un PC con tarjeta grafica.
    #[cfg(windows)]
    #[test]
    #[ignore = "necesita un PC con codificador en la tarjeta grafica"]
    fn la_tarjeta_grafica_cambia_de_tasa_en_marcha() {
        use crate::platform::windows::MediaFoundationEncoder;

        let perfil = QualityProfile {
            target_bitrate_kbps: 20_000,
            // Asi el completo de cada pocos segundos no cae dentro de la prueba.
            target_fps: 60,
            ..perfil_sin_escala()
        };
        let mut codificador =
            MediaFoundationEncoder::new(1_280, 720, &perfil).expect("hay codificador");
        let mut decoder = Decoder::new().expect("decodificador");
        let mut semilla = 1_u32;
        // Todo ruido: gasta siempre lo que se le deje.
        let mut gastar = |codificador: &mut MediaFoundationEncoder| {
            let (mut bytes, mut completos) = (0, 0);
            for i in 0..120 {
                let mut data = vec![0_u8; 1_280 * 720 * 4];
                for byte in &mut data {
                    semilla = semilla.wrapping_mul(1_664_525).wrapping_add(1_013_904_223);
                    *byte = (semilla >> 24) as u8;
                }
                let frame = Frame {
                    width: 1_280,
                    height: 720,
                    stride: 1_280 * 4,
                    data,
                    ..pantalla(0)
                };
                let salida = codificador.encode(&frame).expect("codifica");
                let salida = salida.expect("una por cada imagen");
                decoder.decode(&salida.data).expect("se puede decodificar");
                completos += usize::from(salida.keyframe);
                // Los primeros aun arrastran la tasa de antes.
                if i >= 60 {
                    bytes += salida.data.len();
                }
            }
            println!("{bytes} bytes, {completos} completos");
            (bytes, completos)
        };

        let (alta, _) = gastar(&mut codificador);
        assert!(codificador.set_bitrate(4_000), "la tarjeta lo admite");
        let (baja, completos) = gastar(&mut codificador);
        assert_eq!(completos, 0, "al bajar no empieza de nuevo");
        assert!(baja * 3 < alta, "de {alta} a {baja}");

        assert!(codificador.set_bitrate(20_000));
        let (otra_vez, completos) = gastar(&mut codificador);
        assert_eq!(completos, 0, "ni al subir");
        assert!(baja * 3 < otra_vez, "de {baja} a {otra_vez}");
    }

    #[test]
    fn lo_codificado_se_decodifica_y_se_parece_a_lo_que_entro() {
        // La prueba que da sentido al crate: no basta con que el codificador
        // devuelva bytes, tienen que ser video de verdad.
        let mut encoder = OpenH264Encoder::new(ANCHO, ALTO, &perfil_sin_escala()).expect("prepara");
        let entrada = pantalla(0);

        let salida = encoder
            .encode(&entrada)
            .expect("codifica")
            .expect("el primer fotograma nunca se salta");
        assert!(salida.keyframe, "el primero tiene que ser completo");
        assert_ne!(salida.data, [] as [u8; 0]);
        assert_eq!(
            (salida.width, salida.height),
            (ANCHO as usize, ALTO as usize)
        );

        let mut decoder = Decoder::new().expect("decodificador");
        let vuelta = decodificar(&mut decoder, &salida.data).expect("tiene que decodificarse");

        let error = diferencia(&como_rgb(&entrada), &vuelta);
        assert!(
            error < 12.0,
            "la imagen decodificada tiene que parecerse a la original; \
             diferencia media por canal: {error:.1}"
        );
    }

    #[test]
    fn convertir_el_color_deprisa_no_cambia_los_colores() {
        // La conversion rapida va de varios pixeles en varios y termina aparte los
        // que sobran: se prueban anchos que no son multiplos de nada.
        for (ancho, alto) in [(2, 2), (6, 4), (14, 2), (34, 6), (66, 10), (322, 8)] {
            let imagen: Vec<u8> = (0..ancho * alto * 4_usize)
                .map(|i| (i * 197 + i / 7 * 31) as u8)
                .collect();
            let fuente = || BgraSliceU8::new(&imagen, (ancho, alto));
            let deprisa = YUVBuffer::from_bgra8_source(fuente());
            let despacio = YUVBuffer::from_rgb_source(fuente());
            for (a, b) in [
                (deprisa.y(), despacio.y()),
                (deprisa.u(), despacio.u()),
                (deprisa.v(), despacio.v()),
            ] {
                assert_eq!(a.len(), b.len());
                let peor = a.iter().zip(b).map(|(a, b)| a.abs_diff(*b)).max();
                assert!(peor <= Some(2), "{ancho}x{alto}: {peor:?} de 255");
            }
        }
    }

    #[test]
    fn la_comparacion_distingue_una_imagen_distinta() {
        // Si la comparacion diera por buena cualquier cosa, la prueba de
        // arriba no valdria nada.
        let entrada = pantalla(0);
        let otra = pantalla(32);
        let error = diferencia(&como_rgb(&entrada), &como_rgb(&otra));
        assert!(
            error > 12.0,
            "dos pantallas distintas tienen que diferenciarse: {error:.1}"
        );
    }

    #[test]
    fn una_pantalla_quieta_cuesta_mucho_menos_tras_el_primer_fotograma() {
        // Es la razon de ser de un codificador de video: lo que no cambia no
        // se vuelve a enviar.
        let mut encoder = OpenH264Encoder::new(ANCHO, ALTO, &perfil_sin_escala()).expect("prepara");
        let quieta = pantalla(0);

        let primero = encoder
            .encode(&quieta)
            .expect("codifica")
            .expect("el primero sale");
        let mut despues = 0_usize;
        let mut enviados = 0_usize;
        for _ in 0..5 {
            if let Some(f) = encoder.encode(&quieta).expect("codifica") {
                despues += f.data.len();
                enviados += 1;
            }
        }

        // Lo que importa es el coste **por fotograma**: uno sin cambios tiene
        // que salir mucho mas barato que el completo del principio. Si el
        // codificador decidiera no enviar ninguno, mejor todavia.
        let media = despues.checked_div(enviados).unwrap_or(0);
        assert!(
            media * 4 < primero.data.len(),
            "un fotograma sin cambios ({media} bytes de media, {enviados} enviados) \
             tendria que costar mucho menos que el completo del principio ({} bytes)",
            primero.data.len()
        );
    }

    #[test]
    fn la_tasa_se_cambia_en_marcha_sin_un_fotograma_completo() {
        let mut encoder = OpenH264Encoder::new(ANCHO, ALTO, &perfil_sin_escala()).expect("abre");
        // Un cuarto de la pantalla con ruido, que es lo que mas cuesta. Con toda, la
        // biblioteca ve un cambio de escena y manda completos por su cuenta.
        let mut semilla = 1_u32;
        let mut ruido = move || {
            let mut frame = pantalla(0);
            for fila in frame.data.chunks_mut(frame.stride).take(ALTO as usize / 2) {
                for byte in &mut fila[..ANCHO as usize * 2] {
                    semilla = semilla.wrapping_mul(1_664_525).wrapping_add(1_013_904_223);
                    *byte = (semilla >> 24) as u8;
                }
            }
            frame
        };
        let mut gastar = |encoder: &mut OpenH264Encoder| -> (usize, usize) {
            (0..60).fold((0, 0), |(bytes, completos), _| {
                match encoder.encode(&ruido()).expect("codifica") {
                    Some(f) => (bytes + f.data.len(), completos + usize::from(f.keyframe)),
                    None => (bytes, completos),
                }
            })
        };

        let (antes, _) = gastar(&mut encoder);
        assert!(encoder.set_bitrate(2_000), "la biblioteca lo admite");
        let (despues, completos) = gastar(&mut encoder);

        assert!(despues * 3 < antes, "de {antes} a {despues} bytes");
        assert_eq!(completos, 0, "no hizo falta empezar de nuevo");
    }

    fn con_tasa(kbps: u32) -> OpenH264Encoder {
        let perfil = QualityProfile {
            target_bitrate_kbps: kbps,
            ..perfil_sin_escala()
        };
        OpenH264Encoder::new(ANCHO, ALTO, &perfil).expect("abre")
    }

    #[test]
    fn con_poca_red_un_cambio_de_escena_no_empieza_de_nuevo() {
        // Todo distinto en cada imagen: en modo pantalla saldrian todas completas.
        let completos = |mut encoder: OpenH264Encoder| {
            let mut semilla = 1_u32;
            (0..30)
                .filter(|_| {
                    let mut frame = pantalla(0);
                    for byte in &mut frame.data {
                        semilla = semilla.wrapping_mul(1_664_525).wrapping_add(1_013_904_223);
                        *byte = (semilla >> 24) as u8;
                    }
                    let salida = encoder.encode(&frame).expect("codifica");
                    salida.is_some_and(|f| f.keyframe)
                })
                .count()
        };
        assert_eq!(completos(con_tasa(1_000)), 1, "solo el primero");
        assert!(
            completos(con_tasa(20_000)) > 1,
            "si no, esto no prueba nada"
        );
    }

    #[test]
    fn cambiar_de_modo_pide_rehacer_el_codificador_sin_ir_y_venir() {
        let mut sobrada = con_tasa(5_000);
        sobrada.encode(&pantalla(0)).expect("codifica");
        assert!(sobrada.set_bitrate(TASA_JUSTA_KBPS));
        assert!(!sobrada.set_bitrate(TASA_JUSTA_KBPS - 1));

        let mut justa = con_tasa(1_000);
        justa.encode(&pantalla(0)).expect("codifica");
        assert!(justa.set_bitrate(TASA_DE_SOBRA_KBPS - 1));
        assert!(!justa.set_bitrate(TASA_DE_SOBRA_KBPS));
    }

    #[test]
    fn se_puede_pedir_un_fotograma_completo_cuando_hace_falta() {
        // Lo necesita quien se conecta a mitad de sesion: sin uno completo no
        // puede empezar a decodificar nada.
        let mut encoder = OpenH264Encoder::new(ANCHO, ALTO, &perfil_sin_escala()).expect("prepara");
        encoder.encode(&pantalla(0)).expect("codifica");
        let intermedio = encoder.encode(&pantalla(4)).expect("codifica");
        assert!(
            intermedio.is_none_or(|f| !f.keyframe),
            "sin pedirlo no deberia mandar otro completo tan pronto"
        );

        encoder.request_keyframe();
        let pedido = encoder
            .encode(&pantalla(8))
            .expect("codifica")
            .expect("un completo nunca se salta");
        assert!(pedido.keyframe, "tras pedirlo, tiene que ser completo");
    }

    #[test]
    fn lo_codificado_cumple_el_perfil_base_restringido() {
        // Es lo que la sesion promete al ofrecer el video (`42e01f`), y lo unico
        // que un iPhone acepta. La cabecera del flujo tiene que decir lo mismo.
        let mut encoder = OpenH264Encoder::new(ANCHO, ALTO, &perfil_sin_escala()).expect("prepara");
        let primero = encoder
            .encode(&pantalla(0))
            .expect("codifica")
            .expect("el primero sale");
        let cabecera = primero
            .data
            .windows(6)
            .find(|v| v[..3] == [0, 0, 1] && v[3] & 0x1f == 7)
            .expect("el primero lleva su cabecera");
        assert_eq!(cabecera[4], 66, "perfil base");
        assert_eq!(cabecera[5] & 0x40, 0x40, "restringido: {:08b}", cabecera[5]);
    }

    #[test]
    fn el_perfil_de_calidad_decide_el_tamano() {
        let fluido = QualityProfile::from_preset(QualityPreset::Fluido);
        let encoder = OpenH264Encoder::new(1920, 1080, &fluido).expect("prepara");
        let (ancho, alto) = encoder.size();
        assert_eq!(fluido.scale_percent, 60);
        assert_eq!((ancho, alto), (1152, 648));
        assert_eq!(encoder.name(), "openh264");
    }

    #[test]
    fn un_cambio_de_resolucion_se_dice_en_lugar_de_codificar_cualquier_cosa() {
        let mut encoder = OpenH264Encoder::new(ANCHO, ALTO, &perfil_sin_escala()).expect("prepara");
        let mut otra = pantalla(0);
        otra.width = 160;
        otra.stride = 160 * 4;
        otra.data.truncate(160 * 4 * ALTO as usize);

        assert!(matches!(
            encoder.encode(&otra).unwrap_err(),
            VideoError::BadDimensions { .. }
        ));
    }

    #[test]
    fn una_pantalla_de_tamano_nulo_no_abre_codificador() {
        assert!(matches!(
            OpenH264Encoder::new(0, 1080, &perfil_sin_escala()).unwrap_err(),
            VideoError::BadDimensions { .. }
        ));
    }
}

#[cfg(test)]
mod hilos {
    use super::encoding_threads;

    #[test]
    fn el_codificador_nunca_se_queda_con_la_maquina_entera() {
        let nucleos = std::thread::available_parallelism().map_or(1, std::num::NonZero::get);
        let hilos = usize::from(encoding_threads());

        assert!(
            hilos >= 1,
            "con cero hilos la biblioteca elige por su cuenta"
        );
        assert!(
            hilos <= 4,
            "mas de cuatro trozos por fotograma comprime peor sin ir mas rapido"
        );
        if nucleos > 1 {
            assert!(
                hilos <= nucleos / 2,
                "en una maquina de {nucleos} nucleos, {hilos} hilos dejan el PC \
                 sin margen para lo que la persona este haciendo"
            );
        }
    }
}
