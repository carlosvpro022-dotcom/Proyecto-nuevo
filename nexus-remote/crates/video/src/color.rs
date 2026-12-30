//! Paso de BGRA a NV12, que es lo que admiten las tarjetas graficas.

use openh264::formats::{BgraSliceU8, YUVBuffer, YUVSource};

/// Convierte una imagen BGRA de filas pegadas a NV12.
///
/// Es la conversion del otro codificador, para que los colores no cambien al
/// pasar de uno a otro; solo se ordena distinto: el brillo, y despues los dos
/// planos de color intercalados.
///
/// # Panics
///
/// Si `bgra` no mide lo que dicen `(ancho, alto)`, que tienen que ser pares.
#[must_use]
pub fn nv12(bgra: &[u8], (ancho, alto): (usize, usize)) -> Vec<u8> {
    let yuv = YUVBuffer::from_bgra8_source(BgraSliceU8::new(bgra, (ancho, alto)));
    let mut salida = Vec::with_capacity(ancho * alto * 3 / 2);
    salida.extend_from_slice(&yuv.y()[..ancho * alto]);
    salida.extend(yuv.u().iter().zip(yuv.v()).flat_map(|(&u, &v)| [u, v]));
    salida
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn el_color_va_intercalado_detras_del_brillo() {
        // Azul puro: mucho U y poco V. Al reves seria rojo.
        let azul = [255_u8, 0, 0, 255].repeat(4 * 2);
        let salida = nv12(&azul, (4, 2));

        assert_eq!(salida.len(), 4 * 2 * 3 / 2);
        let (brillo, color) = salida.split_at(8);
        assert!(brillo.iter().all(|&y| y < 60), "{brillo:?}");
        for par in color.as_chunks::<2>().0 {
            assert!(par[0] > 200 && par[1] < 130, "{par:?}");
        }
    }
}
