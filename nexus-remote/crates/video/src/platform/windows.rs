//! Codificador de la tarjeta grafica, a traves de Media Foundation.
//!
//! # Por que Media Foundation
//!
//! Es la puerta que Windows ya trae para el codificador de cualquier fabricante:
//! NVIDIA, AMD e Intel instalan el suyo con su controlador. Hablar directamente
//! con el de NVIDIA obligaria a anadir su biblioteca y no serviria para otro PC.
//!
//! # Como trabaja
//!
//! Los codificadores por hardware son asincronos: avisan de cuando quieren una
//! imagen y de cuando tienen un resultado. Aqui se les da una y se espera la
//! suya, porque en una pantalla remota adelantar imagenes solo anade retraso.
//! La espera tiene limite: un controlador que se cuelga no puede dejar la sesion
//! congelada, y quien llama tiene otro codificador al que pasar.

#![allow(unsafe_code)] // Llamadas a Media Foundation, justificadas una a una.

use std::mem::ManuallyDrop;
use std::sync::OnceLock;
use std::time::{Duration, Instant};

use nexus_capture::frame::Frame;
use nexus_core::QualityProfile;
use windows::Win32::Media::MediaFoundation::{
    CODECAPI_AVEncCommonMeanBitRate, CODECAPI_AVEncCommonRateControlMode, CODECAPI_AVEncMPVGOPSize,
    CODECAPI_AVEncVideoForceKeyFrame, CODECAPI_AVEncVideoMinQP, CODECAPI_AVLowLatencyMode,
    ICodecAPI, IMFActivate, IMFMediaBuffer, IMFMediaEventGenerator, IMFMediaType, IMFSample,
    IMFTransform, METransformHaveOutput, METransformNeedInput, MF_E_NO_EVENTS_AVAILABLE,
    MF_E_TRANSFORM_STREAM_CHANGE, MF_EVENT_FLAG_NO_WAIT, MF_MT_AVG_BITRATE, MF_MT_FRAME_RATE,
    MF_MT_FRAME_SIZE, MF_MT_INTERLACE_MODE, MF_MT_MAJOR_TYPE, MF_MT_MPEG_SEQUENCE_HEADER,
    MF_MT_MPEG2_PROFILE, MF_MT_PIXEL_ASPECT_RATIO, MF_MT_SUBTYPE, MF_TRANSFORM_ASYNC_UNLOCK,
    MF_VERSION, MFCreateMediaType, MFCreateMemoryBuffer, MFCreateSample, MFMediaType_Video,
    MFSTARTUP_LITE, MFStartup, MFT_CATEGORY_VIDEO_ENCODER, MFT_ENUM_FLAG_HARDWARE,
    MFT_ENUM_FLAG_SORTANDFILTER, MFT_FRIENDLY_NAME_Attribute, MFT_MESSAGE_NOTIFY_BEGIN_STREAMING,
    MFT_MESSAGE_NOTIFY_END_STREAMING, MFT_MESSAGE_NOTIFY_START_OF_STREAM, MFT_OUTPUT_DATA_BUFFER,
    MFT_OUTPUT_STREAM_PROVIDES_SAMPLES, MFT_REGISTER_TYPE_INFO, MFTEnumEx, MFVideoFormat_H264,
    MFVideoFormat_NV12, MFVideoInterlace_Progressive, eAVEncCommonRateControlMode_CBR,
    eAVEncH264VProfile_Base, eAVEncH264VProfile_ConstrainedBase,
};
use windows::Win32::System::Com::{CoIncrementMTAUsage, CoTaskMemFree};
use windows::Win32::System::Variant::VARIANT;
use windows::core::{GUID, Interface, PWSTR};

use crate::encoder::{ENTRE_COMPLETOS_S, EncodedFrame, Encoder};
use crate::error::{VideoError, VideoResult};
use crate::{annexb, color, scale};

/// Lo que se espera por una imagen antes de dar la tarjeta por perdida.
///
/// Lo normal son pocos milisegundos. Es holgado porque la primera tarda mas y
/// porque la tarjeta puede estar ocupada con un juego.
const PACIENCIA: Duration = Duration::from_secs(1);

/// Lo menos que se comprime. Por debajo ya no se ve diferencia.
///
/// Con la pantalla casi quieta sobran bits, y sin este suelo la tarjeta los gasta
/// todos en acercarse a cero, donde ademas no todos los decodificadores aciertan.
const QP_MINIMO: u32 = 12;

/// Pausa entre preguntas mientras la tarjeta trabaja.
const PAUSA: Duration = Duration::from_micros(200);

/// Codificador H.264 de la tarjeta grafica.
pub struct MediaFoundationEncoder {
    activador: IMFActivate,
    transformador: IMFTransform,
    eventos: IMFMediaEventGenerator,
    ajustes: ICodecAPI,
    nombre: String,
    scale_percent: u8,
    size: (usize, usize),
    entre_imagenes: i64,
    inicio: Instant,
    ultima_marca: i64,
    /// Imagenes que el codificador ha dicho que acepta.
    pide: u32,
    /// Resultados que ha dicho que tiene.
    listos: u32,
    force_next: bool,
}

// SEGURIDAD: los codificadores por hardware de Media Foundation no pertenecen al
// hilo que los crea, y `preparar` mantiene viva la zona multihilo de COM mientras
// dure el programa. Todo pasa por `&mut self`: nunca hay dos hilos a la vez.
unsafe impl Send for MediaFoundationEncoder {}

impl std::fmt::Debug for MediaFoundationEncoder {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("MediaFoundationEncoder")
            .field("nombre", &self.nombre)
            .field("size", &self.size)
            .finish_non_exhaustive()
    }
}

impl MediaFoundationEncoder {
    /// Prepara el primer codificador por hardware que acepte la configuracion.
    ///
    /// # Errors
    ///
    /// - [`VideoError::BadDimensions`] si la pantalla es de tamano nulo.
    /// - [`VideoError::Codec`] si no hay ninguno, o ninguno la acepta.
    pub fn new(width: u32, height: u32, profile: &QualityProfile) -> VideoResult<Self> {
        if width == 0 || height == 0 {
            return Err(VideoError::BadDimensions {
                reason: format!("{width}x{height}"),
            });
        }
        preparar()?;

        let mut motivo = "este PC no tiene codificador por hardware".to_owned();
        for activador in disponibles()? {
            let nombre = nombre_de(&activador);
            match Self::con(activador, nombre.clone(), (width, height), profile) {
                Ok(listo) => return Ok(listo),
                Err(error) => motivo = format!("{nombre}: {error}"),
            }
        }
        Err(VideoError::Codec(motivo))
    }

    /// Prepara uno concreto.
    fn con(
        activador: IMFActivate,
        nombre: String,
        (width, height): (u32, u32),
        profile: &QualityProfile,
    ) -> VideoResult<Self> {
        let size = scale::target_size(width, height, profile.scale_percent);
        let fps = u32::from(profile.target_fps).max(1);
        let bps = profile.target_bitrate_kbps.saturating_mul(1_000);

        // SEGURIDAD: `activador` es el que acaba de dar la enumeracion, y el tipo
        // pedido es el que corresponde a su categoria.
        let transformador: IMFTransform = unsafe { activador.ActivateObject() }
            .map_err(|e| fallo("no se pudo activar el codificador", &e))?;
        // SEGURIDAD: solo consulta y ajusta atributos de un objeto vivo.
        unsafe {
            transformador
                .GetAttributes()
                .and_then(|a| a.SetUINT32(&MF_TRANSFORM_ASYNC_UNLOCK, 1))
        }
        .map_err(|e| fallo("el codificador no se deja usar", &e))?;
        let eventos: IMFMediaEventGenerator = transformador
            .cast()
            .map_err(|e| fallo("el codificador no avisa de su estado", &e))?;
        let ajustes: ICodecAPI = transformador
            .cast()
            .map_err(|e| fallo("el codificador no se deja ajustar", &e))?;

        // No todos los fabricantes admiten todos. Los que falten no impiden
        // codificar: lo imprescindible va en los formatos, que si se comprueban.
        for (cual, valor) in [
            (&CODECAPI_AVLowLatencyMode, VARIANT::from(true)),
            (
                &CODECAPI_AVEncCommonRateControlMode,
                VARIANT::from(eAVEncCommonRateControlMode_CBR.0.unsigned_abs()),
            ),
            (&CODECAPI_AVEncCommonMeanBitRate, VARIANT::from(bps)),
            // Un fotograma completo cada pocos segundos, como el otro codificador.
            (
                &CODECAPI_AVEncMPVGOPSize,
                VARIANT::from(fps.saturating_mul(ENTRE_COMPLETOS_S)),
            ),
            (&CODECAPI_AVEncVideoMinQP, VARIANT::from(QP_MINIMO)),
        ] {
            // SEGURIDAD: identificador y valor son locales vivos en la llamada.
            let _ = unsafe { ajustes.SetValue(std::ptr::from_ref(cual), &raw const valor) };
        }

        elegir_formatos(&transformador, size, fps, bps)?;

        for mensaje in [
            MFT_MESSAGE_NOTIFY_BEGIN_STREAMING,
            MFT_MESSAGE_NOTIFY_START_OF_STREAM,
        ] {
            // SEGURIDAD: estos avisos no llevan ningun puntero.
            unsafe { transformador.ProcessMessage(mensaje, 0) }
                .map_err(|e| fallo("el codificador no arranca", &e))?;
        }

        Ok(Self {
            activador,
            transformador,
            eventos,
            ajustes,
            nombre,
            scale_percent: profile.scale_percent,
            size,
            entre_imagenes: 10_000_000 / i64::from(fps),
            inicio: Instant::now(),
            ultima_marca: -1,
            pide: 0,
            listos: 0,
            force_next: true,
        })
    }

    /// Recoge un aviso del codificador, esperando hasta el limite.
    fn atender_aviso(&mut self, limite: Instant) -> VideoResult<()> {
        loop {
            // SEGURIDAD: consulta sin esperar sobre un objeto vivo.
            match unsafe { self.eventos.GetEvent(MF_EVENT_FLAG_NO_WAIT) } {
                Ok(evento) => {
                    // SEGURIDAD: lee campos del aviso que se acaba de recibir.
                    let (tipo, estado) = unsafe { (evento.GetType(), evento.GetStatus()) };
                    if let Ok(estado) = estado {
                        estado
                            .ok()
                            .map_err(|e| fallo("el codificador aviso de un error", &e))?;
                    }
                    let tipo = tipo.map_err(|e| fallo("aviso ilegible", &e))?;
                    if tipo == METransformNeedInput.0.unsigned_abs() {
                        self.pide += 1;
                    } else if tipo == METransformHaveOutput.0.unsigned_abs() {
                        self.listos += 1;
                    }
                    return Ok(());
                }
                Err(e) if e.code() == MF_E_NO_EVENTS_AVAILABLE => {
                    if Instant::now() >= limite {
                        return Err(VideoError::Codec("la tarjeta grafica no contesta".into()));
                    }
                    std::thread::sleep(PAUSA);
                }
                Err(e) => return Err(fallo("se perdio el codificador", &e)),
            }
        }
    }

    /// Mete una imagen NV12 en una muestra con su marca de tiempo.
    fn muestra(&mut self, nv12: &[u8]) -> VideoResult<IMFSample> {
        // Tiene que crecer siempre, aunque el reloj no haya avanzado.
        let ahora = i64::try_from(self.inicio.elapsed().as_nanos() / 100).unwrap_or(i64::MAX);
        let marca = ahora.max(self.ultima_marca.saturating_add(1));
        self.ultima_marca = marca;

        let bufer = bufer_de(nv12.len())?;
        escribir(&bufer, nv12)?;
        // SEGURIDAD: `bufer` esta vivo y la muestra guarda su propia referencia.
        unsafe {
            let muestra = MFCreateSample()?;
            muestra.AddBuffer(&bufer)?;
            muestra.SetSampleTime(marca)?;
            muestra.SetSampleDuration(self.entre_imagenes)?;
            Ok(muestra)
        }
    }

    /// Recoge un resultado. `None` si el codificador solo cambio de formato.
    fn recoger(&mut self) -> VideoResult<Option<Vec<u8>>> {
        // SEGURIDAD: consulta de datos sobre un objeto vivo.
        let info = unsafe { self.transformador.GetOutputStreamInfo(0) }?;
        let trae_la_suya = info.dwFlags & MFT_OUTPUT_STREAM_PROVIDES_SAMPLES.0.unsigned_abs() != 0;
        let propia = if trae_la_suya {
            None
        } else {
            let bufer = bufer_de(info.cbSize as usize)?;
            // SEGURIDAD: igual que en `muestra`.
            Some(unsafe {
                let muestra = MFCreateSample()?;
                muestra.AddBuffer(&bufer)?;
                muestra
            })
        };

        let mut salida = [MFT_OUTPUT_DATA_BUFFER {
            pSample: ManuallyDrop::new(propia),
            ..Default::default()
        }];
        let mut estado = 0_u32;
        // SEGURIDAD: `salida` y `estado` son locales vivos durante la llamada.
        let resultado = unsafe {
            self.transformador
                .ProcessOutput(0, &mut salida, &raw mut estado)
        };
        let [
            MFT_OUTPUT_DATA_BUFFER {
                pSample, pEvents, ..
            },
        ] = salida;
        // Se sacan de su envoltorio para que se liberen pase lo que pase.
        let muestra = ManuallyDrop::into_inner(pSample);
        drop(ManuallyDrop::into_inner(pEvents));

        match resultado {
            Ok(()) => muestra
                .ok_or_else(|| VideoError::Codec("el codificador no entrego nada".into()))
                .and_then(|m| leer(&m))
                .map(Some),
            Err(e) if e.code() == MF_E_TRANSFORM_STREAM_CHANGE => {
                // SEGURIDAD: el formato lo propone el propio codificador.
                unsafe {
                    let nuevo = self.transformador.GetOutputAvailableType(0, 0)?;
                    self.transformador.SetOutputType(0, &nuevo, 0)?;
                }
                Ok(None)
            }
            Err(e) => Err(fallo("no se pudo recoger la imagen", &e)),
        }
    }

    /// La cabecera que hace falta para empezar a decodificar.
    fn cabecera(&self) -> Option<Vec<u8>> {
        // SEGURIDAD: `cabecera` tiene el tamano que el propio atributo declara.
        unsafe {
            let tipo = self.transformador.GetOutputCurrentType(0).ok()?;
            let tamano = tipo.GetBlobSize(&MF_MT_MPEG_SEQUENCE_HEADER).ok()?;
            let mut cabecera = vec![0_u8; tamano as usize];
            tipo.GetBlob(&MF_MT_MPEG_SEQUENCE_HEADER, &mut cabecera, None)
                .ok()?;
            Some(cabecera)
        }
    }
}

impl Encoder for MediaFoundationEncoder {
    fn name(&self) -> &str {
        &self.nombre
    }

    fn encode(&mut self, frame: &Frame) -> VideoResult<Option<EncodedFrame>> {
        let (bgra, size) = scale::view(frame, self.scale_percent)?;
        if size != self.size {
            return Err(VideoError::BadDimensions {
                reason: format!(
                    "el fotograma mide {size:?} y el codificador se preparo para {:?}",
                    self.size
                ),
            });
        }
        let muestra = self.muestra(&color::nv12(&bgra, size))?;

        let limite = Instant::now() + PACIENCIA;
        while self.pide == 0 {
            self.atender_aviso(limite)?;
        }
        if self.force_next {
            let si = VARIANT::from(1_u32);
            // SEGURIDAD: identificador y valor son locales vivos en la llamada.
            unsafe {
                self.ajustes
                    .SetValue(&CODECAPI_AVEncVideoForceKeyFrame, &raw const si)
            }
            .map_err(|e| fallo("no admite pedir un fotograma completo", &e))?;
        }
        self.pide -= 1;
        // SEGURIDAD: la muestra esta viva y el codificador guarda su referencia.
        unsafe { self.transformador.ProcessInput(0, &muestra, 0) }
            .map_err(|e| fallo("el codificador rechazo la imagen", &e))?;

        let mut data = loop {
            while self.listos == 0 {
                self.atender_aviso(limite)?;
            }
            self.listos -= 1;
            if let Some(data) = self.recoger()? {
                break data;
            }
        };
        if data.is_empty() {
            return Ok(None);
        }

        let keyframe = annexb::contains(&data, annexb::IDR);
        if keyframe {
            self.force_next = false;
            // Quien se conecte a mitad tiene que poder empezar por aqui.
            if !annexb::contains(&data, annexb::SPS)
                && let Some(mut entera) = self.cabecera()
            {
                entera.append(&mut data);
                data = entera;
            }
        }

        Ok(Some(EncodedFrame {
            data,
            keyframe,
            width: size.0,
            height: size.1,
        }))
    }

    fn request_keyframe(&mut self) {
        self.force_next = true;
    }

    fn set_bitrate(&mut self, kbps: u32) -> bool {
        let valor = VARIANT::from(kbps.saturating_mul(1_000));
        // SEGURIDAD: identificador y valor viven durante la llamada.
        unsafe {
            self.ajustes.SetValue(
                std::ptr::from_ref(&CODECAPI_AVEncCommonMeanBitRate),
                &raw const valor,
            )
        }
        .is_ok()
    }
}

impl Drop for MediaFoundationEncoder {
    fn drop(&mut self) {
        // Devuelve a la tarjeta lo que se reservo. Si falla no hay nada que hacer:
        // ya se esta destruyendo.
        // SEGURIDAD: ambos objetos siguen vivos y no se vuelven a usar.
        unsafe {
            let _ = self
                .transformador
                .ProcessMessage(MFT_MESSAGE_NOTIFY_END_STREAMING, 0);
            let _ = self.activador.ShutdownObject();
        }
    }
}

/// Arranca Media Foundation, una sola vez por programa.
///
/// No se apaga nunca: hacerlo con otro codificador en uso lo dejaria sin suelo.
fn preparar() -> VideoResult<()> {
    static LISTO: OnceLock<Result<(), String>> = OnceLock::new();
    LISTO
        .get_or_init(|| {
            // SEGURIDAD: ninguna de las dos recibe punteros. La primera hace que
            // cualquier hilo pueda usar COM sin apuntarse uno a uno.
            unsafe {
                CoIncrementMTAUsage()
                    .and_then(|_| MFStartup(MF_VERSION, MFSTARTUP_LITE))
                    .map_err(|e| format!("Media Foundation no arranca: {e}"))
            }
        })
        .clone()
        .map_err(VideoError::Codec)
}

/// Codificadores H.264 por hardware de este PC, los preferidos primero.
fn disponibles() -> VideoResult<Vec<IMFActivate>> {
    let entra = MFT_REGISTER_TYPE_INFO {
        guidMajorType: MFMediaType_Video,
        guidSubtype: MFVideoFormat_NV12,
    };
    let sale = MFT_REGISTER_TYPE_INFO {
        guidMajorType: MFMediaType_Video,
        guidSubtype: MFVideoFormat_H264,
    };
    let mut lista: *mut Option<IMFActivate> = std::ptr::null_mut();
    let mut cuantos = 0_u32;
    // SEGURIDAD: todos los punteros son a locales vivos durante la llamada. Si va
    // bien, `lista` apunta a `cuantos` elementos que pasan a ser de quien llama.
    unsafe {
        MFTEnumEx(
            MFT_CATEGORY_VIDEO_ENCODER,
            MFT_ENUM_FLAG_HARDWARE | MFT_ENUM_FLAG_SORTANDFILTER,
            Some(&raw const entra),
            Some(&raw const sale),
            &raw mut lista,
            &raw mut cuantos,
        )
    }
    .map_err(|e| fallo("no se pudo buscar un codificador", &e))?;
    if lista.is_null() {
        return Ok(Vec::new());
    }

    let encontrados = (0..cuantos as usize)
        // SEGURIDAD: `i` esta dentro de la lista, y cada elemento se saca una vez.
        .filter_map(|i| unsafe { lista.add(i).read() })
        .collect();
    // SEGURIDAD: la lista la reservo Windows y sus elementos ya se han sacado.
    unsafe { CoTaskMemFree(Some(lista.cast_const().cast())) };
    Ok(encontrados)
}

/// Como se llama el codificador, para los registros.
fn nombre_de(activador: &IMFActivate) -> String {
    let mut texto = PWSTR::null();
    let mut largo = 0_u32;
    // SEGURIDAD: si la llamada va bien, `texto` es una cadena terminada en cero que
    // reservo Windows; se copia y se libera una sola vez.
    unsafe {
        if activador
            .GetAllocatedString(&MFT_FRIENDLY_NAME_Attribute, &raw mut texto, &raw mut largo)
            .is_err()
            || texto.is_null()
        {
            return "codificador por hardware".to_owned();
        }
        let nombre = String::from_utf16_lossy(texto.as_wide());
        CoTaskMemFree(Some(texto.0.cast_const().cast()));
        nombre
    }
}

/// Dice que sale y que entra, en el orden que exige Media Foundation.
fn elegir_formatos(
    transformador: &IMFTransform,
    size: (usize, usize),
    fps: u32,
    bps: u32,
) -> VideoResult<()> {
    // Perfil base, el que decodifica un iPhone y el que anuncia la oferta. El
    // restringido es ese mismo sin lo que nadie usa, pero no todos lo ofrecen.
    let mut ultimo = Ok(());
    for perfil in [eAVEncH264VProfile_ConstrainedBase, eAVEncH264VProfile_Base] {
        let sale = formato(&MFVideoFormat_H264, size, fps)?;
        // SEGURIDAD: ajusta atributos de un objeto recien creado y lo entrega.
        ultimo = unsafe {
            sale.SetUINT32(&MF_MT_AVG_BITRATE, bps)?;
            sale.SetUINT32(&MF_MT_MPEG2_PROFILE, perfil.0.unsigned_abs())?;
            transformador.SetOutputType(0, &sale, 0)
        };
        if ultimo.is_ok() {
            break;
        }
    }
    ultimo.map_err(|e| fallo("no admite este tamano o calidad", &e))?;

    let entra = formato(&MFVideoFormat_NV12, size, fps)?;
    // SEGURIDAD: entrega un formato vivo; el codificador guarda su referencia.
    unsafe { transformador.SetInputType(0, &entra, 0) }
        .map_err(|e| fallo("no admite imagenes NV12", &e))
}

/// Un formato de video con lo que comparten la entrada y la salida.
fn formato(subtipo: &GUID, size: (usize, usize), fps: u32) -> VideoResult<IMFMediaType> {
    let par = |alto: u32, bajo: u32| (u64::from(alto) << 32) | u64::from(bajo);
    // SEGURIDAD: ajusta atributos de un objeto recien creado.
    unsafe {
        let tipo = MFCreateMediaType()?;
        tipo.SetGUID(&MF_MT_MAJOR_TYPE, &MFMediaType_Video)?;
        tipo.SetGUID(&MF_MT_SUBTYPE, subtipo)?;
        tipo.SetUINT64(&MF_MT_FRAME_SIZE, par(size.0 as u32, size.1 as u32))?;
        tipo.SetUINT64(&MF_MT_FRAME_RATE, par(fps, 1))?;
        tipo.SetUINT64(&MF_MT_PIXEL_ASPECT_RATIO, par(1, 1))?;
        tipo.SetUINT32(
            &MF_MT_INTERLACE_MODE,
            MFVideoInterlace_Progressive.0.unsigned_abs(),
        )?;
        Ok(tipo)
    }
}

/// Reserva memoria para una muestra.
fn bufer_de(largo: usize) -> VideoResult<IMFMediaBuffer> {
    let largo = u32::try_from(largo)
        .map_err(|_| VideoError::Codec("la imagen es demasiado grande".into()))?;
    // SEGURIDAD: solo recibe un tamano.
    Ok(unsafe { MFCreateMemoryBuffer(largo) }?)
}

/// Copia `datos` en un bufer creado para ese tamano.
fn escribir(bufer: &IMFMediaBuffer, datos: &[u8]) -> VideoResult<()> {
    let mut destino = std::ptr::null_mut();
    let mut cabe = 0_u32;
    // SEGURIDAD: entre `Lock` y `Unlock`, `destino` apunta a `cabe` bytes que nadie
    // mas toca, y se comprueba que los datos entran.
    unsafe {
        bufer.Lock(&raw mut destino, Some(&raw mut cabe), None)?;
        let cabe_todo = !destino.is_null() && datos.len() <= cabe as usize;
        if cabe_todo {
            std::ptr::copy_nonoverlapping(datos.as_ptr(), destino, datos.len());
        }
        bufer.Unlock()?;
        if !cabe_todo {
            return Err(VideoError::Codec("el bufer es menor de lo pedido".into()));
        }
        bufer.SetCurrentLength(datos.len() as u32)?;
    }
    Ok(())
}

/// Copia lo que trae una muestra.
fn leer(muestra: &IMFSample) -> VideoResult<Vec<u8>> {
    let mut origen = std::ptr::null_mut();
    let mut largo = 0_u32;
    // SEGURIDAD: entre `Lock` y `Unlock`, `origen` apunta a `largo` bytes validos.
    unsafe {
        let bufer = muestra.ConvertToContiguousBuffer()?;
        bufer.Lock(&raw mut origen, None, Some(&raw mut largo))?;
        let datos = if origen.is_null() {
            Vec::new()
        } else {
            std::slice::from_raw_parts(origen, largo as usize).to_vec()
        };
        bufer.Unlock()?;
        Ok(datos)
    }
}

fn fallo(que: &str, error: &windows::core::Error) -> VideoError {
    VideoError::Codec(format!("{que}: {error}"))
}

impl From<windows::core::Error> for VideoError {
    fn from(error: windows::core::Error) -> Self {
        Self::Codec(error.to_string())
    }
}
