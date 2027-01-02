//! Los pasos, en orden, y como deshacerlos.

use std::fmt::Display;
use std::io::{ErrorKind, Write as _};
use std::net::TcpListener;
use std::path::{Path, PathBuf};
use std::process::{Command, ExitCode};
use std::time::Duration;

use nexus_host_core::instance::Instance;
use nexus_host_core::panel::PanelAsk;
use nexus_host_core::panel_link::Remote;
use nexus_host_core::{data_directory, first_run, identity};
use nexus_local_channel::names::{CORE_SERVICE, ENTRY_SERVICE, FIRST_RUN_PIPE, SUPERVISOR_SERVICE};
use nexus_local_channel::{Expected, Sid, connect};
use nexus_service::manage::{Manager, Spec, asks_before_elevating, protected_folder, shortcut};
use nexus_service::{Place, is_installed, open_as_admin};
use serde_json::Value;

use crate::data::{self, Past, Return};
use crate::programs::{self, Programs};
use crate::tailnet;

/// El nombre de la regla del cortafuegos.
const RULE: &str = "NEXUS REMOTE - servicio";
/// Lo que arrancaba solo el servidor de antes, en la carpeta de inicio de la persona.
const OLD_START: &str = "NEXUS REMOTE servidor.lnk";
/// Lo que se espera a que el nucleo conteste.
const PATIENCE: Duration = Duration::from_secs(20);

type Done<T = ()> = Result<T, String>;

/// Dice que se estaba haciendo cuando algo fallo.
trait While<T> {
    fn when(self, what: &str) -> Done<T>;
}

impl<T, E: Display> While<T> for Result<T, E> {
    fn when(self, what: &str) -> Done<T> {
        self.map_err(|error| format!("{what}: {error}"))
    }
}

pub fn main() -> ExitCode {
    let mut args: Vec<String> = std::env::args().skip(1).collect();
    // La ventana que se abre como administrador se cerraria sin dejar leer.
    let wait = args.iter().any(|arg| arg == "--esperar");
    args.retain(|arg| arg != "--esperar");
    let result = match args.iter().map(String::as_str).collect::<Vec<_>>()[..] {
        [what @ ("instalar" | "quitar")] => elevated(what, None),
        [what @ ("instalar" | "quitar"), "--cuenta", sid] => elevated(what, Some(sid)),
        _ => Err("se usa asi: nexus-instalador instalar | quitar".to_owned()),
    };
    if let Err(error) = &result {
        eprintln!("\nNO SE HA PODIDO. {error}.");
    }
    if wait {
        print!("\nPulse Intro para cerrar.");
        let _ = std::io::stdout().flush();
        let _ = std::io::stdin().read_line(&mut String::new());
    }
    if result.is_ok() {
        ExitCode::SUCCESS
    } else {
        ExitCode::FAILURE
    }
}

/// Hace `what`, o se vuelve a abrir como administrador para hacerlo.
fn elevated(what: &str, from: Option<&str>) -> Done {
    let me = Sid::of_this_process().when("la cuenta")?;
    let manager = match Manager::open() {
        Ok(manager) => manager,
        Err(error) if error.kind() == ErrorKind::PermissionDenied && from.is_none() => {
            let program = std::env::current_exe().when("este programa")?;
            let args = format!("{what} --cuenta {} --esperar", me.as_str());
            open_as_admin(&program, &args).when("hace falta el permiso de Windows")?;
            println!("Sigue en la otra ventana.");
            return Ok(());
        }
        Err(error) => return Err(format!("los servicios de Windows: {error}")),
    };
    // La clave del equipo solo la puede leer la cuenta que la guardo.
    if from.is_some_and(|sid| sid != me.as_str()) {
        return Err(
            "el permiso se dio con otra cuenta; hace falta que la de siempre sea \
                    administradora del PC"
                .to_owned(),
        );
    }
    if !["S-1-5-21-", "S-1-12-1-"]
        .iter()
        .any(|person| me.as_str().starts_with(person))
    {
        return Err("esto lo instala una persona con su cuenta, no el sistema".to_owned());
    }
    let app = data_directory();
    let Some(_alone) = Instance::acquire(&app).when("la carpeta de la aplicacion")? else {
        return Err("NEXUS REMOTE esta abierto: cierrelo del todo y repita".to_owned());
    };
    let places = Places::find(app)?;
    if what == "instalar" {
        install(&manager, &places, &me)
    } else {
        remove(&manager, &places)
    }
}

/// Donde va cada cosa.
struct Places {
    /// Los datos de la aplicacion, de la persona.
    app: PathBuf,
    /// Los programas.
    programs: PathBuf,
    /// Lo de los servicios.
    data: PathBuf,
}

impl Places {
    fn find(app: PathBuf) -> Done<Self> {
        let folder = |place: Place| {
            let base = place.path().when("las carpetas de Windows")?;
            Ok::<_, String>(base.join("NexusRemote"))
        };
        Ok(Self {
            app,
            programs: folder(Place::Programs)?,
            data: folder(Place::Data)?,
        })
    }

    fn core(&self) -> PathBuf {
        self.data.join("nucleo")
    }

    fn supervisor(&self) -> PathBuf {
        self.data.join("supervisor")
    }

    fn entry(&self) -> PathBuf {
        self.data.join("entrada")
    }

    /// La ventana, en el menu Inicio.
    fn menu(&self) -> Option<PathBuf> {
        let menu = r"Microsoft\Windows\Start Menu\Programs\NEXUS REMOTE.lnk";
        Some(self.data.parent()?.join(menu))
    }

    /// El acceso directo del servidor de antes: donde Windows lo abre, y donde se guarda.
    fn old_start(&self) -> Option<[PathBuf; 2]> {
        let start = self
            .app
            .parent()?
            .join(r"Microsoft\Windows\Start Menu\Programs\Startup");
        Some([start.join(OLD_START), self.app.join(OLD_START)])
    }
}

fn install(manager: &Manager, places: &Places, owner: &Sid) -> Done {
    let from = std::env::current_exe().when("este programa")?;
    let from = from.parent().ok_or("este programa no tiene carpeta")?;
    let first = !is_installed(CORE_SERVICE);
    // Lo que puede faltar fuera de aqui se mira antes de tocar nada.
    let private = tailnet::name()?;
    if private.is_some() {
        if !is_installed(ENTRY_SERVICE) && TcpListener::bind("127.0.0.1:8443").is_err() {
            return Err(
                "ya hay un servidor en marcha: cierre su ventana negra y repita".to_owned(),
            );
        }
        tailnet::share()?;
    }
    // Lo primero: si la carpeta la preparo otro, no se sigue ni se borra nada de ella.
    protected_folder(&places.data, &[]).when("la carpeta de datos")?;
    println!("Copiando los programas...");
    let programs = Programs::prepare(from, &places.programs).when("los programas")?;
    let result = stop(manager)
        .and_then(|()| programs.swap().when("los programas"))
        .and_then(|()| set_up(manager, places, owner, private.as_deref()));
    let attends = match result {
        Ok(attends) => {
            programs.keep();
            attends
        }
        Err(error) => {
            eprintln!("Algo no va ({error}). Se deja como estaba...");
            let undone = if first {
                take_out(manager, places)
            } else {
                stop(manager)
                    .and_then(|()| programs.undo().when("los programas"))
                    .and_then(|()| start(manager))
            };
            return Err(match undone {
                Ok(()) => format!("{error}. Todo queda como estaba"),
                Err(also) => format!("{error}. Y al dejarlo como estaba: {also}"),
            });
        }
    };
    println!("\nListo: NEXUS REMOTE arranca con Windows, sin que nadie inicie sesion.");
    if let Some(name) = &private {
        println!("Se entra por https://{name}/, solo desde sus dispositivos con Tailscale.");
    } else if !is_installed(ENTRY_SERVICE) {
        println!(
            "Sin Tailscale no se instala la entrada: sigue haciendo falta iniciar-servidor.bat."
        );
    }
    println!(
        "Lo que tenia la aplicacion sigue en {}.",
        places.app.display()
    );
    if !attends {
        println!(
            "\nFALTA UN PASO: hasta que usted lo diga, este PC no atiende a nadie al \
             arrancar, y el telefono dira que no esta disponible. Abra NEXUS REMOTE y, en el \
             Panel, marque «Empezar a atender al abrir la aplicacion» y pulse «Empezar a \
             atender»."
        );
    }
    if !asks_before_elevating() {
        println!(
            "\nATENCION: este PC no pregunta antes de dar permiso de administrador. Mientras \
             sea asi, cualquier programa puede dar acceso a otro telefono sin que usted lo \
             vea. Se cambia en Windows, en «Cambiar configuracion de Control de cuentas de \
             usuario»."
        );
    }
    Ok(())
}

/// Deja los servicios en marcha. Dice si el nucleo atiende por si solo: lo decide la persona
/// en la ventana, y aqui no se cambia.
fn set_up(manager: &Manager, places: &Places, owner: &Sid, private: Option<&str>) -> Done<bool> {
    println!("Creando los servicios...");
    let command = |program: &str| {
        let program = places.programs.join(program);
        format!("\"{}\" --cuenta {}", program.display(), owner.as_str())
    };
    manager
        .install(&Spec {
            name: CORE_SERVICE,
            title: "NEXUS REMOTE",
            about: "Atiende a los dispositivos emparejados con este PC. No tiene privilegios.",
            command: command(programs::CORE),
            account: format!(r"NT SERVICE\{CORE_SERVICE}"),
            privileges: &["SeChangeNotifyPrivilege"],
        })
        .when("el servicio del nucleo")?;
    manager
        .install(&Spec {
            name: SUPERVISOR_SERVICE,
            title: "NEXUS REMOTE (Supervisor)",
            about: "Abre el agente de NEXUS REMOTE en el escritorio de su propietario.",
            command: command(programs::SUPERVISOR),
            account: "LocalSystem".to_owned(),
            privileges: &SUPERVISOR_PRIVILEGES,
        })
        .when("el servicio del Supervisor")?;
    let core = Sid::of_service(CORE_SERVICE).when("la cuenta del servicio")?;
    protected_folder(&places.supervisor(), &[]).when("la carpeta del Supervisor")?;
    protected_folder(&places.core(), &[core.as_str()]).when("la carpeta del nucleo")?;
    allow_in(&places.programs.join(programs::CORE))?;
    let window = places.programs.join(programs::WINDOW);
    if let (Some(menu), true) = (places.menu(), window.is_file()) {
        shortcut(&menu, &window).when("el menu Inicio")?;
    }

    let fresh = !identity::exists(&places.core());
    let past = if fresh {
        println!("Copiando la configuracion y los dispositivos...");
        let vault = nexus_keyvault::default_vault();
        data::bring(&places.app, &places.core(), vault.as_ref()).when("los datos")?
    } else {
        None
    };
    manager.start(CORE_SERVICE).when("el nucleo no arranca")?;
    let runtime = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .when("el instalador")?;
    let summary = runtime.block_on(async {
        if fresh {
            hand_over(past.as_ref()).await?;
        }
        check(past.as_ref()).await
    })?;
    if let Some(name) = private {
        open_entry(manager, places, name, &summary)?;
        if summary["signaling_url"].is_null() {
            runtime.block_on(use_entry(name))?;
        }
    } else if is_installed(ENTRY_SERVICE) {
        manager.start(ENTRY_SERVICE).when("la entrada no arranca")?;
    }
    manager
        .start(SUPERVISOR_SERVICE)
        .when("el Supervisor no arranca")?;
    Ok(summary["attend_on_open"] == true)
}

/// Pone el servicio que da a la red. Solo atiende al equipo de `summary`.
fn open_entry(manager: &Manager, places: &Places, name: &str, summary: &Value) -> Done {
    let program = places.programs.join(programs::ENTRY);
    manager
        .install(&Spec {
            name: ENTRY_SERVICE,
            title: "NEXUS REMOTE (Entrada)",
            about: "La pagina que abre el telefono. Solo se llega por Tailscale.",
            command: format!("\"{}\" --nombre {name}", program.display()),
            account: format!(r"NT SERVICE\{ENTRY_SERVICE}"),
            privileges: &["SeChangeNotifyPrivilege"],
        })
        .when("el servicio de entrada")?;
    let account = Sid::of_service(ENTRY_SERVICE).when("la cuenta de la entrada")?;
    protected_folder(&places.entry(), &[account.as_str()]).when("la carpeta de la entrada")?;
    let host = data::host_list(&summary["device_id"], &summary["public_key"])
        .ok_or("no se sabe que equipo es este")?;
    std::fs::write(places.entry().join("hosts.json"), host).when("la carpeta de la entrada")?;
    manager.start(ENTRY_SERVICE).when("la entrada no arranca")?;
    // El servidor de antes ya no tiene que abrirse solo: querria el mismo puerto.
    if let Some([there, kept]) = places.old_start() {
        absent(std::fs::rename(there, kept)).when("el inicio automatico de antes")?;
    }
    Ok(())
}

/// En un equipo sin configurar, le dice que atienda por la entrada que se acaba de poner.
async fn use_entry(name: &str) -> Done {
    let service = Remote::default();
    let url = "ws://127.0.0.1:8443/v1/signaling".to_owned();
    let exposure = PanelAsk::SetNetworkExposure {
        udp_port: 51820,
        public_endpoint: Some(name.to_owned()),
    };
    for ask in [PanelAsk::SetSignalingUrl { url }, exposure] {
        let done = service.answer(ask).await;
        done.map_err(|error| format!("la configuracion: {}", error.message))?;
    }
    Ok(())
}

/// Le da la clave al servicio, o le dice que empiece de cero.
async fn hand_over(past: Option<&Past>) -> Done {
    let core = Expected::Service(CORE_SERVICE.to_owned());
    let pipe = connect(FIRST_RUN_PIPE, &core, PATIENCE)
        .await
        .when("el nucleo no contesta")?;
    let who = first_run::ask(pipe, past.map(|past| &past.identity))
        .await
        .when("la identidad del equipo")?;
    println!("El equipo es {}.", who.device_id);
    Ok(())
}

/// Comprueba que el servicio atiende, y que es quien debe y conoce a quien debe.
async fn check(past: Option<&Past>) -> Done<Value> {
    let service = Remote::default();
    let until = tokio::time::Instant::now() + PATIENCE;
    let summary = loop {
        match service.answer(PanelAsk::HostSummary).await {
            Ok(summary) => break summary,
            Err(_) if tokio::time::Instant::now() < until => {
                tokio::time::sleep(Duration::from_millis(200)).await;
            }
            Err(error) => return Err(format!("el nucleo no contesta: {}", error.message)),
        }
    };
    if summary["key_protected"] != true {
        return Err("la clave del equipo no ha quedado cifrada".to_owned());
    }
    let Some(past) = past else {
        return Ok(summary);
    };
    if summary["device_id"] != past.identity.device_id().to_string() {
        return Err("el servicio no es el mismo equipo".to_owned());
    }
    if summary["active_devices"] != past.devices.len() {
        return Err("el servicio no tiene los mismos dispositivos".to_owned());
    }
    println!("Dispositivos que pueden entrar, los mismos que antes:");
    for name in &past.devices {
        println!("  - {name}");
    }
    Ok(summary)
}

fn start(manager: &Manager) -> Done {
    for name in [ENTRY_SERVICE, CORE_SERVICE, SUPERVISOR_SERVICE] {
        if is_installed(name) {
            manager.start(name).when(name)?;
        }
    }
    Ok(())
}

fn stop(manager: &Manager) -> Done {
    for name in [SUPERVISOR_SERVICE, CORE_SERVICE, ENTRY_SERVICE] {
        manager.stop(name).when(name)?;
    }
    Ok(())
}

fn remove(manager: &Manager, places: &Places) -> Done {
    stop(manager)?;
    let core = places.core();
    let back = if core.exists() {
        data::give_back(&core, &places.app).when("los datos")?
    } else {
        Return::Nothing
    };
    if back == Return::Different {
        // No se borra lo unico que queda de ese equipo.
        take_out_all_but_data(manager, places)?;
        println!("Quitado. Los datos siguen en {}:", core.display());
        println!("la aplicacion es otro equipo y habria que emparejar otra vez.");
        return Ok(());
    }
    take_out(manager, places)?;
    println!("Quitado. La aplicacion vuelve a atender ella, cuando se abra.");
    if let Return::Done {
        before: Some(before),
    } = back
    {
        println!(
            "Tiene los dispositivos de ahora; los de antes estan en {}.",
            before.display()
        );
    }
    Ok(())
}

/// Lo quita todo, tambien los datos del servicio.
fn take_out(manager: &Manager, places: &Places) -> Done {
    take_out_all_but_data(manager, places)?;
    data::forget(&places.core()).when("los datos del servicio")?;
    // Solo quedan los registros, en carpetas que hizo este programa.
    for folder in [places.core(), places.supervisor(), places.entry()] {
        absent(std::fs::remove_dir_all(folder)).when("los registros")?;
    }
    absent(std::fs::remove_dir(&places.data)).when("la carpeta de datos")
}

fn take_out_all_but_data(manager: &Manager, places: &Places) -> Done {
    for name in [SUPERVISOR_SERVICE, CORE_SERVICE, ENTRY_SERVICE] {
        manager.remove(name).when(name)?;
    }
    if let Some([there, kept]) = places.old_start() {
        absent(std::fs::rename(kept, there)).when("el inicio automatico de antes")?;
    }
    if let Some(menu) = places.menu() {
        absent(std::fs::remove_file(menu)).when("el menu Inicio")?;
    }
    // Si no habia regla, `netsh` dice que no; no importa.
    let _ = firewall(&["delete", "rule", &format!("name={RULE}")]);
    programs::remove(&places.programs).when("los programas")
}

fn absent(result: std::io::Result<()>) -> std::io::Result<()> {
    match result {
        Err(error) if error.kind() == ErrorKind::NotFound => Ok(()),
        other => other,
    }
}

/// Deja que un telefono de la misma red llegue directo al nucleo. Solo a ese programa,
/// solo UDP y solo en redes que la persona marco como privadas.
fn allow_in(program: &Path) -> Done {
    let (name, program) = (
        format!("name={RULE}"),
        format!("program={}", program.display()),
    );
    let _ = firewall(&["delete", "rule", &name]);
    let rule = [
        "add",
        "rule",
        &name,
        "dir=in",
        "action=allow",
        "protocol=UDP",
        "profile=private",
        &program,
    ];
    if firewall(&rule).when("el cortafuegos")? {
        Ok(())
    } else {
        Err("el cortafuegos no admite la regla".to_owned())
    }
}

fn firewall(args: &[&str]) -> std::io::Result<bool> {
    let netsh = Place::System.path()?.join("netsh.exe");
    let output = Command::new(netsh)
        .args(["advfirewall", "firewall"])
        .args(args)
        .output()?;
    Ok(output.status.success())
}

/// Los justos para abrir un programa en la sesion de otra cuenta.
const SUPERVISOR_PRIVILEGES: [&str; 4] = [
    "SeTcbPrivilege",
    "SeAssignPrimaryTokenPrivilege",
    "SeIncreaseQuotaPrivilege",
    "SeChangeNotifyPrivilege",
];
