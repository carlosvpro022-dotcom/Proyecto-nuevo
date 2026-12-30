//! El mejor codificador disponible, con el de siempre detras.

use nexus_capture::frame::Frame;
use nexus_core::QualityProfile;

use crate::encoder::{EncodedFrame, Encoder, OpenH264Encoder};
use crate::error::{VideoError, VideoResult};

/// Recibe la tasa que se haya puesto en marcha, si se cambio la del principio.
type Respaldo = Box<dyn FnOnce(Option<u32>) -> VideoResult<Box<dyn Encoder>> + Send>;

/// Usa un codificador hasta que falla, y entonces sigue con otro.
///
/// Una tarjeta grafica puede dejar de contestar a mitad de sesion: se actualiza
/// el controlador, o se reinicia sola. Eso no puede cortar la sesion habiendo un
/// codificador que no depende de ella.
pub struct FallbackEncoder {
    activo: Box<dyn Encoder>,
    respaldo: Option<Respaldo>,
    kbps: Option<u32>,
}

impl std::fmt::Debug for FallbackEncoder {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("FallbackEncoder")
            .field("activo", &self.activo.name())
            .field("queda_respaldo", &self.respaldo.is_some())
            .finish_non_exhaustive()
    }
}

impl FallbackEncoder {
    /// Empieza con `activo`; `respaldo` solo se prepara si llega a hacer falta.
    pub fn new(
        activo: Box<dyn Encoder>,
        respaldo: impl FnOnce(Option<u32>) -> VideoResult<Box<dyn Encoder>> + Send + 'static,
    ) -> Self {
        Self {
            activo,
            respaldo: Some(Box::new(respaldo)),
            kbps: None,
        }
    }
}

impl Encoder for FallbackEncoder {
    fn name(&self) -> &str {
        self.activo.name()
    }

    fn encode(&mut self, frame: &Frame) -> VideoResult<Option<EncodedFrame>> {
        // Los demas errores son de la imagen, y con otro codificador seguirian.
        let detalle = match self.activo.encode(frame) {
            Err(VideoError::Codec(detalle)) => detalle,
            otro => return otro,
        };
        let Some(respaldo) = self.respaldo.take() else {
            return Err(VideoError::Codec(detalle));
        };
        tracing::warn!(codificador = self.activo.name(), %detalle, "falla; se sigue con otro");
        // El nuevo empieza por un fotograma completo: lo pedido no se pierde.
        self.activo = respaldo(self.kbps)?;
        self.activo.encode(frame)
    }

    fn request_keyframe(&mut self) {
        self.activo.request_keyframe();
    }

    fn set_bitrate(&mut self, kbps: u32) -> bool {
        let cambiada = self.activo.set_bitrate(kbps);
        if cambiada {
            self.kbps = Some(kbps);
        }
        cambiada
    }
}

/// Prepara el mejor codificador de este equipo.
///
/// En Windows, el de la tarjeta grafica si lo hay; si no, o si falla mas tarde,
/// el de siempre, que funciona en cualquiera.
///
/// # Errors
///
/// Los de [`OpenH264Encoder::new`], que es el ultimo recurso.
pub fn best_encoder(
    width: u32,
    height: u32,
    profile: &QualityProfile,
) -> VideoResult<Box<dyn Encoder>> {
    #[cfg(windows)]
    match crate::platform::windows::MediaFoundationEncoder::new(width, height, profile) {
        Ok(tarjeta) => {
            tracing::info!(codificador = tarjeta.name(), "codifica la tarjeta grafica");
            let profile = *profile;
            return Ok(Box::new(FallbackEncoder::new(
                Box::new(tarjeta),
                move |kbps| software(width, height, con_tasa(profile, kbps)),
            )));
        }
        Err(motivo) => tracing::info!(%motivo, "codifica el procesador"),
    }
    software(width, height, *profile)
}

#[cfg(any(windows, test))]
const fn con_tasa(mut profile: QualityProfile, kbps: Option<u32>) -> QualityProfile {
    if let Some(kbps) = kbps {
        profile.target_bitrate_kbps = kbps;
    }
    profile
}

fn software(width: u32, height: u32, profile: QualityProfile) -> VideoResult<Box<dyn Encoder>> {
    Ok(Box::new(OpenH264Encoder::new(width, height, &profile)?))
}

#[cfg(test)]
mod tests {
    use super::*;
    use nexus_capture::frame::PixelFormat;
    use nexus_core::{QualityPreset, Timestamp};

    /// Codificador que contesta siempre el mismo error.
    struct Roto(fn() -> VideoError);

    impl Encoder for Roto {
        fn name(&self) -> &'static str {
            "roto"
        }
        fn encode(&mut self, _: &Frame) -> VideoResult<Option<EncodedFrame>> {
            Err(self.0())
        }
        fn request_keyframe(&mut self) {}
        fn set_bitrate(&mut self, _: u32) -> bool {
            true
        }
    }

    fn con_respaldo(error: fn() -> VideoError) -> FallbackEncoder {
        FallbackEncoder::new(Box::new(Roto(error)), |_| {
            software(64, 64, QualityProfile::from_preset(QualityPreset::Nitido))
        })
    }

    fn gris() -> Frame {
        Frame {
            width: 64,
            height: 64,
            format: PixelFormat::Bgra8,
            stride: 64 * 4,
            data: vec![128; 64 * 64 * 4],
            captured_at: Timestamp(0),
            monitor_index: 0,
        }
    }

    #[test]
    fn si_la_tarjeta_falla_se_sigue_con_el_procesador_en_la_misma_imagen() {
        let mut codificador = con_respaldo(|| VideoError::Codec("sin tarjeta".into()));
        let salida = codificador
            .encode(&gris())
            .expect("no se corta la sesion")
            .expect("la imagen llega igual");
        assert!(salida.keyframe, "el otro extremo tiene que poder empezar");
        assert_eq!(codificador.name(), "openh264");
    }

    #[test]
    fn el_respaldo_empieza_con_la_tasa_que_estaba_puesta() {
        let vista = std::sync::Arc::new(std::sync::Mutex::new(None));
        let copia = std::sync::Arc::clone(&vista);
        let mut encoder = FallbackEncoder::new(
            Box::new(Roto(|| VideoError::Codec("de prueba".to_owned()))),
            move |kbps| {
                let perfil = con_tasa(QualityProfile::from_preset(QualityPreset::Nitido), kbps);
                *copia.lock().expect("sin envenenar") = Some(perfil.target_bitrate_kbps);
                software(64, 64, perfil)
            },
        );
        assert!(encoder.set_bitrate(900));
        encoder.encode(&gris()).expect("sigue con el otro");
        assert_eq!(*vista.lock().expect("sin envenenar"), Some(900));
    }

    #[test]
    fn una_imagen_de_otro_tamano_no_descarta_la_tarjeta() {
        let mut codificador = con_respaldo(|| VideoError::BadDimensions {
            reason: "otra".into(),
        });
        assert!(matches!(
            codificador.encode(&gris()),
            Err(VideoError::BadDimensions { .. })
        ));
        assert_eq!(codificador.name(), "roto");
    }

    #[test]
    fn si_tambien_falla_el_respaldo_se_dice() {
        let mut codificador = FallbackEncoder::new(
            Box::new(Roto(|| VideoError::Codec("sin tarjeta".into()))),
            |_| Ok(Box::new(Roto(|| VideoError::Codec("tampoco".into())))),
        );
        for _ in 0..2 {
            assert_eq!(
                codificador.encode(&gris()),
                Err(VideoError::Codec("tampoco".into()))
            );
        }
    }
}
