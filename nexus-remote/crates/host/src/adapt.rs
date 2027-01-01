//! Que se sacrifica cuando la red no da para la calidad pedida.
//!
//! Primero, comprimir mas: cuesta un aviso al codificador y casi no se nota. Solo si
//! no basta se baja el ritmo, y por ultimo el tamano. Las dos cosas obligan a empezar
//! con un fotograma completo, asi que se cambian de tarde en tarde.

use std::time::{Duration, Instant};

use nexus_core::QualityProfile;

/// Un reparto de lo que haya: hasta cuantas imagenes por segundo y a que tamano.
struct Reparto {
    /// Kilobits por segundo a partir de los que vale.
    desde: u32,
    fps: u16,
    escala: u8,
}

/// De mas a menos red. El primero no recorta nada, y el ultimo vale siempre.
const REPARTOS: [Reparto; 4] = [
    Reparto {
        desde: 5_000,
        fps: QualityProfile::MAX_FPS,
        escala: QualityProfile::MAX_SCALE,
    },
    Reparto {
        desde: 2_000,
        fps: 30,
        escala: QualityProfile::MAX_SCALE,
    },
    Reparto {
        desde: 800,
        fps: 30,
        escala: 60,
    },
    Reparto {
        desde: 0,
        fps: 15,
        escala: 50,
    },
];

/// Lo que se espera para mejorar el reparto despues de cambiarlo.
const ANTES_DE_MEJORAR: Duration = Duration::from_secs(5);

/// Ajusta la calidad pedida a lo que cabe por la red.
#[derive(Debug, Default)]
pub struct Adaptation {
    reparto: usize,
    cambio: Option<Instant>,
}

impl Adaptation {
    /// La calidad con la que hay que enviar.
    ///
    /// `red` son los kilobits por segundo que caben, o nada si no hay que limitar.
    /// Nunca es mejor que la pedida.
    pub fn profile(
        &mut self,
        pedida: QualityProfile,
        red: Option<u32>,
        ahora: Instant,
    ) -> QualityProfile {
        if !pedida.allow_adaptive_downscale {
            return pedida;
        }
        let kbps = red.unwrap_or(u32::MAX);
        let segun = |kbps: u32| {
            REPARTOS
                .iter()
                .position(|r| kbps >= r.desde)
                .unwrap_or(REPARTOS.len() - 1)
        };
        let toca = segun(kbps);
        // Para mejorar tiene que sobrar: si no, en el limite se estaria cambiando sin
        // parar.
        let mejor = segun(kbps / 3 * 2);
        let reciente = self
            .cambio
            .is_some_and(|antes| ahora.saturating_duration_since(antes) < ANTES_DE_MEJORAR);
        let nuevo = if toca > self.reparto {
            toca
        } else if mejor < self.reparto && !reciente {
            mejor
        } else {
            self.reparto
        };
        if nuevo != self.reparto {
            self.reparto = nuevo;
            self.cambio = Some(ahora);
        }

        let reparto = &REPARTOS[self.reparto];
        QualityProfile {
            target_fps: pedida.target_fps.min(reparto.fps),
            // Lo que falta es para los paquetes que haya que repetir.
            target_bitrate_kbps: pedida.target_bitrate_kbps.min(kbps - kbps / 10),
            scale_percent: pedida.scale_percent.min(reparto.escala),
            ..pedida
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const PEDIDA: QualityProfile = QualityProfile {
        target_fps: 60,
        target_bitrate_kbps: 20_000,
        scale_percent: 100,
        allow_adaptive_downscale: true,
    };

    fn segundos(n: u64) -> Duration {
        Duration::from_secs(n)
    }

    #[test]
    fn sin_limite_se_envia_lo_que_se_pidio() {
        let mut adaptar = Adaptation::default();
        assert_eq!(adaptar.profile(PEDIDA, None, Instant::now()), PEDIDA);
        assert_eq!(
            adaptar.profile(PEDIDA, Some(40_000), Instant::now()),
            PEDIDA
        );
    }

    #[test]
    fn primero_se_comprime_luego_baja_el_ritmo_y_al_final_el_tamano() {
        let mut adaptar = Adaptation::default();
        let ahora = Instant::now();
        let esperado = [
            (9_000, 60, 100),
            (3_000, 30, 100),
            (1_000, 30, 60),
            (400, 15, 50),
        ];
        for (kbps, fps, escala) in esperado {
            let p = adaptar.profile(PEDIDA, Some(kbps), ahora);
            assert_eq!(
                (p.target_bitrate_kbps, p.target_fps, p.scale_percent),
                (kbps * 9 / 10, fps, escala)
            );
        }
    }

    #[test]
    fn se_mejora_solo_si_sobra_y_ha_pasado_un_rato() {
        let mut adaptar = Adaptation::default();
        let ahora = Instant::now();
        adaptar.profile(PEDIDA, Some(1_000), ahora);

        let p = adaptar.profile(PEDIDA, None, ahora + segundos(1));
        assert_eq!(p.scale_percent, 60, "acaba de cambiar");
        let p = adaptar.profile(PEDIDA, Some(2_100), ahora + segundos(6));
        assert_eq!(p.scale_percent, 60, "va demasiado justo");
        let p = adaptar.profile(PEDIDA, None, ahora + segundos(7));
        assert_eq!(p, PEDIDA);
    }

    #[test]
    fn nunca_se_envia_mejor_calidad_que_la_pedida() {
        let ligera = QualityProfile {
            target_fps: 20,
            target_bitrate_kbps: 1_500,
            scale_percent: 40,
            ..PEDIDA
        };
        let ahora = Instant::now();
        assert_eq!(
            Adaptation::default().profile(ligera, Some(9_000), ahora),
            ligera
        );
        let p = Adaptation::default().profile(ligera, Some(900), ahora);
        assert_eq!((p.target_fps, p.scale_percent), (20, 40));
    }

    #[test]
    fn quien_no_quiere_que_se_ajuste_recibe_lo_que_pidio() {
        let fija = QualityProfile {
            allow_adaptive_downscale: false,
            ..PEDIDA
        };
        assert_eq!(
            Adaptation::default().profile(fija, Some(300), Instant::now()),
            fija
        );
    }
}
