//! Reduccion de tamano de un fotograma antes de codificarlo.
//!
//! ## Por que hay que escalar
//!
//! Los perfiles de calidad llevan un porcentaje de escala, y no es un adorno:
//! es lo que hace que una pantalla 4K quepa en una conexion movil. Enviarla a
//! resolucion nativa sin mas gastaria el ancho de banda en pixeles que el iPad
//! ni siquiera puede mostrar.
//!
//! ## Por que se promedia y no se toma un pixel de cada N
//!
//! Lo que se transmite es **texto**: una ventana de codigo, un menu, un
//! documento. Quedarse con un pixel de cada N y tirar el resto convierte las
//! letras finas en puntos sueltos, porque el trazo de una letra mide un pixel
//! y la mitad de las veces cae justo en el pixel descartado.
//!
//! Promediando los pixeles que caen en cada destino, el trazo no desaparece:
//! se vuelve gris. Un gris es mucho mas legible que un hueco, y ademas el
//! codificador lo comprime mejor que un patron de puntos.

use std::borrow::Cow;

use nexus_capture::frame::{Frame, PixelFormat};

use crate::error::{VideoError, VideoResult};

/// Un fotograma BGRA sin relleno entre filas, listo para el codificador.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Bgra {
    /// Ancho en pixeles.
    pub width: usize,
    /// Alto en pixeles.
    pub height: usize,
    /// Cuatro bytes por pixel, filas pegadas.
    pub data: Vec<u8>,
}

/// Dimensiones de salida para una escala dada.
///
/// H.264 con submuestreo 4:2:0 exige lados pares: el plano de color va a la
/// mitad de resolucion en cada eje y un lado impar no se puede partir en dos.
/// Se redondea hacia abajo, y nunca por debajo de 2.
#[must_use]
pub fn target_size(width: u32, height: u32, scale_percent: u8) -> (usize, usize) {
    let escala = f64::from(scale_percent.clamp(1, 100)) / 100.0;
    let ancho = ((f64::from(width) * escala).round() as usize).max(2) & !1;
    let alto = ((f64::from(height) * escala).round() as usize).max(2) & !1;
    (ancho.max(2), alto.max(2))
}

/// Pixeles BGRA de filas pegadas, con su ancho y su alto.
pub type Pixels<'a> = (Cow<'a, [u8]>, (usize, usize));

/// Los pixeles listos para codificar y su tamano, copiando solo si hace falta.
///
/// Al 100 % la captura ya viene como la quiere el codificador, y copiarla entera
/// sesenta veces por segundo cuesta varios milisegundos por imagen.
///
/// # Errors
///
/// Los de [`prepare`].
pub fn view(frame: &Frame, scale_percent: u8) -> VideoResult<Pixels<'_>> {
    let origen = (frame.width as usize, frame.height as usize);
    let largo = origen.0 * origen.1 * 4;
    if frame.format == PixelFormat::Bgra8
        && frame.stride == origen.0 * 4
        && largo > 0
        && target_size(frame.width, frame.height, scale_percent) == origen
        && let Some(pixeles) = frame.data.get(..largo)
    {
        return Ok((Cow::Borrowed(pixeles), origen));
    }
    let lista = prepare(frame, scale_percent)?;
    Ok((Cow::Owned(lista.data), (lista.width, lista.height)))
}

/// Convierte un fotograma capturado en BGRA compacto del tamano pedido.
///
/// Acepta `Bgra8` y `Rgba8`, intercambiando los canales cuando hace falta, y
/// respeta el `stride` del original, que en Windows suele traer relleno al
/// final de cada fila.
///
/// # Errors
///
/// - [`VideoError::UnsupportedFormat`] con un formato planar como `Nv12`.
/// - [`VideoError::MalformedFrame`] si los datos no llegan a lo que anuncian.
/// - [`VideoError::BadDimensions`] si el fotograma esta vacio.
pub fn prepare(frame: &Frame, scale_percent: u8) -> VideoResult<Bgra> {
    let origen_ancho = frame.width as usize;
    let origen_alto = frame.height as usize;
    if origen_ancho == 0 || origen_alto == 0 {
        return Err(VideoError::BadDimensions {
            reason: format!("{origen_ancho}x{origen_alto}"),
        });
    }

    let intercambiar = match frame.format {
        PixelFormat::Bgra8 => false,
        PixelFormat::Rgba8 => true,
        PixelFormat::Nv12 => {
            return Err(VideoError::UnsupportedFormat { format: "nv12" });
        }
    };

    let necesario = frame.stride * origen_alto;
    if frame.stride < origen_ancho * 4 || frame.data.len() < necesario {
        return Err(VideoError::MalformedFrame(format!(
            "stride {} y {} bytes para {origen_ancho}x{origen_alto}",
            frame.stride,
            frame.data.len()
        )));
    }

    let (ancho, alto) = target_size(frame.width, frame.height, scale_percent);
    let mut data = vec![0_u8; ancho * alto * 4];

    if (ancho, alto) == (origen_ancho, origen_alto) {
        for (fila, destino) in frame
            .data
            .chunks(frame.stride)
            .zip(data.chunks_exact_mut(ancho * 4))
        {
            destino.copy_from_slice(&fila[..ancho * 4]);
        }
    } else {
        reducir(frame, (ancho, alto), &mut data);
    }
    for pixel in data.as_chunks_mut::<4>().0 {
        if intercambiar {
            pixel.swap(0, 2);
        }
        pixel[3] = 255;
    }

    Ok(Bgra {
        width: ancho,
        height: alto,
        data,
    })
}

/// Que pixeles de origen caen en cada uno de destino, en un eje.
fn tramos(origen: usize, destino: usize) -> impl Iterator<Item = std::ops::Range<usize>> {
    (0..destino).map(move |i| {
        let desde = i * origen / destino;
        let hasta = ((i + 1) * origen).div_ceil(destino).min(origen);
        desde..hasta.max(desde + 1)
    })
}

/// Bits de precision del inverso con el que se divide.
const PRECISION: u32 = 40;

/// Promedia los pixeles que caen en cada destino.
///
/// Suma primero las filas y despues los pixeles vecinos, en lugar de recorrer un
/// cuadrado por pixel: el resultado es el mismo y el compilador puede sumar una
/// fila entera de varios en varios. Dividir es lo mas lento de todo, y solo hay
/// unos pocos divisores distintos, asi que se multiplica por su inverso. Con
/// [`PRECISION`] bits es exacto para cualquier cuadrado de hasta 65 000 pixeles;
/// el mayor posible, al 1 %, es de unos 10 000.
fn reducir(frame: &Frame, (ancho, alto): (usize, usize), data: &mut [u8]) {
    let origen_ancho = frame.width as usize;
    let columnas: Vec<_> = tramos(origen_ancho, ancho).collect();
    let mut suma = vec![0_u32; origen_ancho * 4];

    let filas = tramos(frame.height as usize, alto);
    for (filas, destino) in filas.zip(data.chunks_exact_mut(ancho * 4)) {
        let cuantas = filas.len();
        suma.fill(0);
        for y in filas {
            let fila = &frame.data[y * frame.stride..][..origen_ancho * 4];
            for (total, valor) in suma.iter_mut().zip(fila) {
                *total += u32::from(*valor);
            }
        }

        let (pixeles, _) = suma.as_chunks::<4>();
        let (mut divisor, mut inverso) = (0, 0);
        for (columna, salida) in columnas.iter().zip(destino.as_chunks_mut::<4>().0) {
            let cuenta = cuantas * columna.len();
            if cuenta != divisor {
                divisor = cuenta;
                inverso = (1_u64 << PRECISION).div_ceil(cuenta as u64);
            }
            let mut total = [0_u32; 4];
            for pixel in &pixeles[columna.clone()] {
                for (t, valor) in total.iter_mut().zip(pixel) {
                    *t += valor;
                }
            }
            for (byte, t) in salida.iter_mut().zip(total) {
                *byte = ((u64::from(t) * inverso) >> PRECISION) as u8;
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use nexus_core::Timestamp;

    /// Fotograma BGRA con el color que diga la funcion, por pixel.
    fn frame(
        width: u32,
        height: u32,
        stride_extra: usize,
        color: impl Fn(u32, u32) -> [u8; 4],
    ) -> Frame {
        let stride = width as usize * 4 + stride_extra;
        let mut data = vec![0_u8; stride * height as usize];
        for y in 0..height {
            for x in 0..width {
                let p = y as usize * stride + x as usize * 4;
                data[p..p + 4].copy_from_slice(&color(x, y));
            }
        }
        Frame {
            width,
            height,
            format: PixelFormat::Bgra8,
            stride,
            data,
            captured_at: Timestamp(0),
            monitor_index: 0,
        }
    }

    #[test]
    fn al_cien_por_cien_no_se_copia_y_con_relleno_si() {
        let pegado = Frame {
            width: 4,
            height: 2,
            format: PixelFormat::Bgra8,
            stride: 16,
            data: (0..32).collect(),
            captured_at: nexus_core::Timestamp(0),
            monitor_index: 0,
        };
        let (pixeles, tamano) = view(&pegado, 100).expect("valido");
        assert!(matches!(pixeles, Cow::Borrowed(_)));
        assert_eq!((pixeles.as_ref(), tamano), (&pegado.data[..], (4, 2)));

        // El relleno del final de cada fila no puede llegar al codificador.
        let mut data = pegado.data.clone();
        data.splice(16..16, [99; 8]);
        data.extend([99; 8]);
        let con_relleno = Frame {
            stride: 24,
            data,
            ..pegado
        };
        let (pixeles, _) = view(&con_relleno, 100).expect("valido");
        assert_eq!(pixeles.len(), 32);
        assert!(!pixeles.contains(&99));

        // Y uno que miente sobre su tamano se rechaza igual que siempre.
        let corto = Frame {
            stride: 16,
            data: vec![0; 20],
            ..con_relleno
        };
        assert!(matches!(
            view(&corto, 100),
            Err(VideoError::MalformedFrame(_))
        ));
    }

    #[test]
    fn sin_escala_el_fotograma_sale_igual() {
        let f = frame(4, 4, 0, |x, y| [x as u8 * 10, y as u8 * 10, 200, 255]);
        let salida = prepare(&f, 100).expect("prepara");
        assert_eq!((salida.width, salida.height), (4, 4));
        // El alfa se fija a opaco; el resto tiene que coincidir.
        for i in 0..16 {
            assert_eq!(&salida.data[i * 4..i * 4 + 3], &f.data[i * 4..i * 4 + 3]);
        }
    }

    #[test]
    fn el_relleno_de_fila_no_se_cuela_en_la_imagen() {
        // En Windows cada fila suele traer bytes de relleno al final. Si se
        // ignorara el stride, la imagen saldria inclinada.
        let f = frame(4, 4, 64, |x, _| [x as u8 * 60, 0, 0, 255]);
        let salida = prepare(&f, 100).expect("prepara");
        for y in 0..4 {
            for x in 0..4_usize {
                let p = (y * 4 + x) * 4;
                assert_eq!(salida.data[p], x as u8 * 60, "pixel ({x}, {y})");
            }
        }
    }

    #[test]
    fn a_la_mitad_se_promedian_los_cuatro_pixeles() {
        // Cuatro pixeles de un cuadrado 2x2 con valores 0, 10, 20 y 30
        // tienen que dar 15, no uno de los cuatro.
        let f = frame(2, 2, 0, |x, y| {
            let v = (y * 2 + x) as u8 * 10;
            [v, v, v, 255]
        });
        let salida = prepare(&f, 50).expect("prepara");
        assert_eq!((salida.width, salida.height), (2, 2), "el minimo son dos");

        // Con una imagen 4x4 a la mitad, cada destino promedia cuatro.
        let g = frame(4, 4, 0, |x, y| {
            let v = if (x + y) % 2 == 0 { 0 } else { 200 };
            [v, v, v, 255]
        });
        let media = prepare(&g, 50).expect("prepara");
        assert_eq!((media.width, media.height), (2, 2));
        for i in 0..4 {
            assert_eq!(
                media.data[i * 4],
                100,
                "un damero a la mitad tiene que dar gris, no negro ni blanco"
            );
        }
    }

    /// La definicion, escrita sin prisa: la media de cada cuadrado, canal a canal.
    fn despacio(f: &Frame, (ancho, alto): (usize, usize)) -> Vec<u8> {
        let (w, h) = (f.width as usize, f.height as usize);
        let mut salida = Vec::with_capacity(ancho * alto * 4);
        for y in 0..alto {
            for x in 0..ancho {
                let filas = y * h / alto..((y + 1) * h).div_ceil(alto).min(h);
                let columnas = x * w / ancho..((x + 1) * w).div_ceil(ancho).min(w);
                let media = |canal: usize| {
                    let total: usize = filas
                        .clone()
                        .flat_map(|sy| columnas.clone().map(move |sx| sy * f.stride + sx * 4))
                        .map(|p| usize::from(f.data[p + canal]))
                        .sum();
                    (total / (filas.len() * columnas.len())) as u8
                };
                salida.extend([media(0), media(1), media(2), 255]);
            }
        }
        salida
    }

    #[test]
    fn reducir_deprisa_da_exactamente_la_media() {
        // El camino rapido suma por filas y divide multiplicando por el inverso.
        // Un redondeo distinto en un solo pixel aqui se nota.
        let ruido = |x: u32, y: u32| {
            let n = (x * 7_919 + y * 104_729 + 13).wrapping_mul(2_654_435_761);
            n.to_be_bytes()
        };
        for (w, h) in [(101, 77), (64, 48), (37, 5), (4, 90)] {
            for relleno in [0, 28] {
                let f = frame(w, h, relleno, ruido);
                for escala in [1, 25, 33, 50, 60, 85, 99, 100] {
                    let salida = prepare(&f, escala).expect("prepara");
                    assert!(
                        salida.data == despacio(&f, (salida.width, salida.height)),
                        "{w}x{h} con {relleno} de relleno al {escala} %"
                    );
                }
            }
        }
    }

    #[test]
    fn un_trazo_fino_no_desaparece_al_reducir() {
        // La razon de promediar: una linea de un pixel sobre fondo negro.
        // Tomando un pixel de cada dos desapareceria la mitad de las veces.
        let f = frame(8, 2, 0, |x, _| {
            if x == 3 {
                [255, 255, 255, 255]
            } else {
                [0, 0, 0, 255]
            }
        });
        let salida = prepare(&f, 50).expect("prepara");
        let visible = salida
            .data
            .as_chunks::<4>()
            .0
            .iter()
            .any(|p| p[0] > 0 && p[0] < 255);
        assert!(
            visible,
            "el trazo tiene que quedar como gris, no desaparecer: {:?}",
            salida
                .data
                .as_chunks::<4>()
                .0
                .iter()
                .map(|p| p[0])
                .collect::<Vec<_>>()
        );
    }

    #[test]
    fn los_lados_siempre_salen_pares() {
        // H.264 en 4:2:0 no admite lados impares.
        for (w, h, escala) in [
            (1920, 1080, 60),
            (1366, 768, 85),
            (3, 3, 100),
            (101, 77, 33),
        ] {
            let (ancho, alto) = target_size(w, h, escala);
            assert_eq!(ancho % 2, 0, "{w}x{h} al {escala} %");
            assert_eq!(alto % 2, 0, "{w}x{h} al {escala} %");
            assert!(ancho >= 2 && alto >= 2);
        }
    }

    #[test]
    fn rgba_se_convierte_a_bgra() {
        let mut f = frame(2, 2, 0, |_, _| [10, 20, 30, 255]);
        f.format = PixelFormat::Rgba8;
        let salida = prepare(&f, 100).expect("prepara");
        // Entraba R=10, G=20, B=30; tiene que salir B=30, G=20, R=10.
        assert_eq!(&salida.data[0..3], &[30, 20, 10]);
    }

    #[test]
    fn un_formato_planar_se_rechaza_en_lugar_de_leerse_mal() {
        let mut f = frame(4, 4, 0, |_, _| [0, 0, 0, 255]);
        f.format = PixelFormat::Nv12;
        assert_eq!(
            prepare(&f, 100).unwrap_err(),
            VideoError::UnsupportedFormat { format: "nv12" }
        );
    }

    #[test]
    fn un_fotograma_que_miente_sobre_su_tamano_se_rechaza() {
        let mut f = frame(4, 4, 0, |_, _| [0, 0, 0, 255]);
        f.data.truncate(10);
        assert!(matches!(
            prepare(&f, 100).unwrap_err(),
            VideoError::MalformedFrame(_)
        ));
    }

    #[test]
    fn un_fotograma_vacio_se_rechaza() {
        let mut f = frame(4, 4, 0, |_, _| [0, 0, 0, 255]);
        f.width = 0;
        assert!(matches!(
            prepare(&f, 100).unwrap_err(),
            VideoError::BadDimensions { .. }
        ));
    }
}
