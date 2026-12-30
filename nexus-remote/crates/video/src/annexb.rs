//! Lo justo del formato Annex B para saber que trae un trozo de H.264.

/// Unidad que abre un fotograma decodificable por si solo.
pub const IDR: u8 = 5;
/// Cabecera sin la que no se puede empezar a decodificar.
pub const SPS: u8 = 7;

/// Si el flujo trae alguna unidad de ese tipo.
#[must_use]
pub fn contains(data: &[u8], kind: u8) -> bool {
    // El codigo de inicio de cuatro bytes acaba en el de tres.
    data.windows(4)
        .any(|w| w[..3] == [0, 0, 1] && w[3] & 0x1F == kind)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn se_encuentran_las_unidades_con_los_dos_codigos_de_inicio() {
        let flujo = [0, 0, 0, 1, 0x67, 9, 9, 0, 0, 1, 0x65, 1, 2];
        assert!(contains(&flujo, SPS));
        assert!(contains(&flujo, IDR));
        assert!(!contains(&flujo, 8));
    }

    #[test]
    fn lo_que_no_llega_a_unidad_no_se_confunde_con_una() {
        assert!(!contains(&[], IDR));
        assert!(!contains(&[0, 0, 1], IDR));
        assert!(!contains(&[1, 0, 1, 0x65], IDR));
    }
}
