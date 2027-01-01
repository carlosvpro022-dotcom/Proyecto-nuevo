//! El escritorio que se maneja, este donde este.
//!
//! La sesion decide que se puede hacer; el escritorio lo hace. La aplicacion tiene el
//! suyo en el mismo proceso ([`LocalDesktop`]). Un servicio no tiene escritorio, y se lo
//! pide a un agente que corre con la cuenta de la persona (ADR-0026).

use std::sync::Arc;
use std::sync::mpsc::Receiver;

use nexus_clipboard::{Clipboard, default_clipboard};
use nexus_core::QualityProfile;
use nexus_core::monitor::MonitorLayout;
use nexus_file_transfer::AccessPolicy;
use nexus_input::InputInjector;
use nexus_power::{PowerControl, default_power};
use tokio::sync::mpsc::Sender;

use crate::files::{FileService, Files};
use crate::runtime::{InjectorSource, PlatformInjectors};
use crate::screen::{self, CapturerSource, PlatformCapturers, ScreenCommand, ScreenOutput};
use crate::sound::{self, SoundControl, SoundOutput, SoundSource};

/// Todo lo que una sesion puede ver y tocar del equipo.
pub trait Desktop: Send + Sync {
    /// Los monitores que hay ahora mismo, o `None` si no se puede saber.
    ///
    /// Se pregunta cada poco durante la sesion, y desde un hilo que puede esperar.
    fn monitors(&self) -> Option<MonitorLayout>;

    /// Envia la pantalla hasta que se cierre cualquiera de los dos canales. Ocupa el hilo.
    fn serve_screen(
        &self,
        monitor: u8,
        profile: &QualityProfile,
        commands: &Receiver<ScreenCommand>,
        frames: &Sender<ScreenOutput>,
    );

    /// Envia el sonido hasta que se le pida parar. Ocupa el hilo.
    fn serve_sound(&self, control: &SoundControl, output: &Sender<SoundOutput>);

    /// El raton y el teclado de una sesion.
    fn injector(&self) -> Box<dyn InputInjector + Send>;

    /// El portapapeles de una sesion.
    fn clipboard(&self) -> Box<dyn Clipboard>;

    /// Con lo que se bloquea el equipo.
    fn power(&self) -> Box<dyn PowerControl>;

    /// Los archivos de una sesion, todavia sin ninguna carpeta.
    fn files(&self) -> Box<dyn Files>;

    /// Ensena en el escritorio quien esta conectado, o que ya no hay nadie.
    ///
    /// Por omision no hace nada: la aplicacion ya lo dice en su ventana.
    fn announce(&self, _who: Option<&str>) {}
}

/// El escritorio en el que corre este mismo proceso.
///
/// Por omision es el del equipo. Las pruebas cambian las piezas que necesitan.
#[derive(Clone)]
pub struct LocalDesktop {
    /// De donde salen el raton y el teclado.
    pub injectors: Arc<dyn InjectorSource>,
    /// De donde sale la pantalla.
    pub capturers: Arc<dyn CapturerSource>,
    /// De donde sale el portapapeles.
    pub clipboards: fn() -> Box<dyn Clipboard>,
    /// De donde sale el sonido.
    pub sounds: SoundSource,
    /// Como se ensena quien esta conectado.
    pub announcer: fn(Option<&str>),
}

impl Default for LocalDesktop {
    fn default() -> Self {
        Self {
            injectors: Arc::new(PlatformInjectors),
            capturers: Arc::new(PlatformCapturers),
            clipboards: default_clipboard,
            sounds: nexus_audio::default_capturer,
            announcer: |_| {},
        }
    }
}

impl Desktop for LocalDesktop {
    fn monitors(&self) -> Option<MonitorLayout> {
        self.capturers.monitors()
    }

    fn serve_screen(
        &self,
        monitor: u8,
        profile: &QualityProfile,
        commands: &Receiver<ScreenCommand>,
        frames: &Sender<ScreenOutput>,
    ) {
        screen::serve(self.capturers.as_ref(), monitor, profile, commands, frames);
    }

    fn serve_sound(&self, control: &SoundControl, output: &Sender<SoundOutput>) {
        sound::serve(self.sounds, control, output);
    }

    fn injector(&self) -> Box<dyn InputInjector + Send> {
        self.injectors.create()
    }

    fn clipboard(&self) -> Box<dyn Clipboard> {
        (self.clipboards)()
    }

    fn power(&self) -> Box<dyn PowerControl> {
        default_power()
    }

    fn files(&self) -> Box<dyn Files> {
        Box::new(FileService::new(AccessPolicy::empty()))
    }

    fn announce(&self, who: Option<&str>) {
        (self.announcer)(who);
    }
}
