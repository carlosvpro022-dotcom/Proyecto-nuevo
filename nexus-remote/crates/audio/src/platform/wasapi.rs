//! Lo que suena en Windows, con WASAPI en modo bucle.
//!
//! El modo bucle entrega la mezcla que va a los altavoces. **No abre el microfono**:
//! solo se abre el dispositivo de salida. En los altavoces se sigue oyendo igual.
//!
//! Cuando nada suena, Windows no entrega muestras. Y se entrega siempre en
//! [`AudioFormat::STEREO_48K`], tenga el dispositivo el formato que tenga: de
//! convertirlo se encarga Windows.

// Cada bloque `unsafe` de este archivo lleva su justificacion.
#![allow(unsafe_code)]

use std::time::{Duration, Instant};

use nexus_core::Timestamp;
use windows::Win32::Media::Audio::{
    AUDCLNT_BUFFERFLAGS_SILENT, AUDCLNT_E_DEVICE_INVALIDATED, AUDCLNT_SHAREMODE_SHARED,
    AUDCLNT_STREAMFLAGS_AUTOCONVERTPCM, AUDCLNT_STREAMFLAGS_LOOPBACK,
    AUDCLNT_STREAMFLAGS_SRC_DEFAULT_QUALITY, IAudioCaptureClient, IAudioClient, IMMDevice,
    IMMDeviceEnumerator, MMDeviceEnumerator, WAVE_FORMAT_PCM, WAVEFORMATEX, eConsole, eRender,
};
use windows::Win32::System::Com::{
    CLSCTX_ALL, COINIT_MULTITHREADED, CoCreateInstance, CoInitializeEx, CoTaskMemFree,
    CoUninitialize,
};
use windows::core::HRESULT;

use crate::{AudioBuffer, AudioCapturer, AudioError, AudioFormat, AudioResult};

/// Memoria que se pide a Windows, en unidades de cien nanosegundos: 200 ms.
const BUFFER: i64 = 2_000_000;

/// Cada cuanto se mira si la persona cambio de altavoces.
const CHECK_DEVICE: Duration = Duration::from_secs(1);

/// «No se encontro el elemento»: no hay ninguna salida de sonido.
const NOT_FOUND: HRESULT = HRESULT(0x8007_0490_u32.cast_signed());

/// COM iniciado en este hilo, hasta que se suelta.
struct Com;

impl Com {
    fn new() -> AudioResult<Self> {
        // SAFETY: sin punteros. Cada inicio correcto se empareja con un cierre en `Drop`,
        // en el mismo hilo, porque los objetos COM de al lado no se pueden mover de el.
        unsafe { CoInitializeEx(None, COINIT_MULTITHREADED) }
            .ok()
            .map_err(|error| fallo(&error))?;
        Ok(Self)
    }
}

impl Drop for Com {
    fn drop(&mut self) {
        // SAFETY: empareja el inicio correcto de `new`.
        unsafe { CoUninitialize() };
    }
}

/// Una captura en marcha. El orden importa: COM se cierra lo ultimo.
struct Running {
    capture: IAudioCaptureClient,
    client: IAudioClient,
    enumerator: IMMDeviceEnumerator,
    device_id: String,
    checked_at: Instant,
    _com: Com,
}

/// Captura lo que suena por la salida predeterminada.
#[derive(Default)]
pub struct LoopbackCapturer {
    running: Option<Running>,
}

impl std::fmt::Debug for LoopbackCapturer {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("LoopbackCapturer")
            .field("running", &self.running.is_some())
            .finish()
    }
}

fn fallo(error: &windows::core::Error) -> AudioError {
    match error.code() {
        NOT_FOUND => AudioError::NoOutputDevice,
        AUDCLNT_E_DEVICE_INVALIDATED => AudioError::DeviceChanged,
        _ => AudioError::System(error.to_string()),
    }
}

/// La salida predeterminada y su identificador.
fn default_output(enumerator: &IMMDeviceEnumerator) -> AudioResult<(IMMDevice, String)> {
    // SAFETY: llamadas COM sobre una interfaz viva. El identificador lo reserva Windows,
    // acaba en cero, y se copia antes de liberarlo una sola vez.
    unsafe {
        let device = enumerator
            .GetDefaultAudioEndpoint(eRender, eConsole)
            .map_err(|error| fallo(&error))?;
        let raw = device.GetId().map_err(|error| fallo(&error))?;
        let id = raw.to_string();
        CoTaskMemFree(Some(raw.as_ptr().cast()));
        let id = id.map_err(|error| AudioError::System(error.to_string()))?;
        Ok((device, id))
    }
}

impl Running {
    fn open() -> AudioResult<Self> {
        let com = Com::new()?;
        // SAFETY: COM esta iniciado en este hilo y la clase es la del sistema.
        let enumerator: IMMDeviceEnumerator =
            unsafe { CoCreateInstance(&MMDeviceEnumerator, None, CLSCTX_ALL) }
                .map_err(|error| fallo(&error))?;
        let (device, device_id) = default_output(&enumerator)?;

        let format = AudioFormat::STEREO_48K;
        let block = format.frame_bytes() as u16;
        let wave = WAVEFORMATEX {
            wFormatTag: WAVE_FORMAT_PCM as u16,
            nChannels: u16::from(format.channels),
            nSamplesPerSec: format.sample_rate_hz,
            nAvgBytesPerSec: format.sample_rate_hz * u32::from(block),
            nBlockAlign: block,
            wBitsPerSample: u16::from(format.bits_per_sample),
            cbSize: 0,
        };
        // SAFETY: `wave` vive durante toda la llamada y describe PCM sin datos extra
        // (`cbSize` a cero). El resto son llamadas COM sobre interfaces recien creadas.
        let (client, capture) = unsafe {
            let client: IAudioClient = device
                .Activate(CLSCTX_ALL, None)
                .map_err(|error| fallo(&error))?;
            client
                .Initialize(
                    AUDCLNT_SHAREMODE_SHARED,
                    AUDCLNT_STREAMFLAGS_LOOPBACK
                        | AUDCLNT_STREAMFLAGS_AUTOCONVERTPCM
                        | AUDCLNT_STREAMFLAGS_SRC_DEFAULT_QUALITY,
                    BUFFER,
                    0,
                    &raw const wave,
                    None,
                )
                .map_err(|error| fallo(&error))?;
            let capture: IAudioCaptureClient =
                client.GetService().map_err(|error| fallo(&error))?;
            client.Start().map_err(|error| fallo(&error))?;
            (client, capture)
        };
        Ok(Self {
            capture,
            client,
            enumerator,
            device_id,
            checked_at: Instant::now(),
            _com: com,
        })
    }

    /// Si la persona ha cambiado de altavoces, por ejemplo al enchufar unos auriculares.
    fn device_changed(&mut self) -> bool {
        if self.checked_at.elapsed() < CHECK_DEVICE {
            return false;
        }
        self.checked_at = Instant::now();
        default_output(&self.enumerator).is_ok_and(|(_, id)| id != self.device_id)
    }

    /// Copia un bloque, o nada si no hay.
    fn next_block(&self, data: &mut Vec<u8>) -> AudioResult<bool> {
        // SAFETY: `GetBuffer` presta `frames` fotogramas en `start` hasta `ReleaseBuffer`,
        // que se llama siempre y con la misma cuenta. Se copian antes. Si vienen marcados
        // como silencio, el contenido no vale y no se lee.
        unsafe {
            if self
                .capture
                .GetNextPacketSize()
                .map_err(|error| fallo(&error))?
                == 0
            {
                return Ok(false);
            }
            let (mut start, mut frames, mut flags) = (std::ptr::null_mut(), 0, 0);
            self.capture
                .GetBuffer(&raw mut start, &raw mut frames, &raw mut flags, None, None)
                .map_err(|error| fallo(&error))?;
            let bytes = frames as usize * AudioFormat::STEREO_48K.frame_bytes();
            if flags & AUDCLNT_BUFFERFLAGS_SILENT.0.cast_unsigned() != 0 || start.is_null() {
                data.resize(data.len() + bytes, 0);
            } else {
                data.extend_from_slice(std::slice::from_raw_parts(start, bytes));
            }
            self.capture
                .ReleaseBuffer(frames)
                .map_err(|error| fallo(&error))?;
        }
        Ok(true)
    }
}

impl AudioCapturer for LoopbackCapturer {
    fn name(&self) -> &'static str {
        "wasapi"
    }

    fn format(&self) -> AudioResult<AudioFormat> {
        Ok(AudioFormat::STEREO_48K)
    }

    fn start(&mut self) -> AudioResult<()> {
        self.stop()?;
        self.running = Some(Running::open()?);
        Ok(())
    }

    fn stop(&mut self) -> AudioResult<()> {
        if let Some(running) = self.running.take() {
            // SAFETY: interfaz viva. Que falle da igual: se suelta a continuacion.
            let _ = unsafe { running.client.Stop() };
        }
        Ok(())
    }

    fn read(&mut self, now: Timestamp) -> AudioResult<AudioBuffer> {
        let running = self.running.as_mut().ok_or(AudioError::NoOutputDevice)?;
        if running.device_changed() {
            return Err(AudioError::DeviceChanged);
        }
        let mut data = Vec::new();
        while running.next_block(&mut data)? {}
        if data.is_empty() {
            return Err(AudioError::WouldBlock);
        }
        Ok(AudioBuffer {
            format: AudioFormat::STEREO_48K,
            data,
            captured_at: now,
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn captura_o_dice_que_no_hay_altavoces() {
        // Los equipos donde corren las pruebas no suelen tener sonido.
        let mut capturer = LoopbackCapturer::default();
        match capturer.start() {
            Ok(()) => assert!(matches!(
                capturer.read(Timestamp::now()),
                Ok(_) | Err(AudioError::WouldBlock)
            )),
            Err(error) => assert_eq!(error, AudioError::NoOutputDevice),
        }
        capturer.stop().expect("para");
        assert!(capturer.read(Timestamp::now()).is_err());
    }
}
