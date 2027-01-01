//! Tailscale: como se llama este equipo en la red privada, y que la entrada se vea en ella
//! y solo en ella.

#[cfg(windows)]
use std::path::PathBuf;
#[cfg(windows)]
use std::process::Command;

use serde_json::Value;

/// Donde escucha la entrada.
#[cfg(windows)]
const HERE: &str = "127.0.0.1:8443";

#[cfg(windows)]
fn program() -> Option<PathBuf> {
    let base = nexus_service::Place::Programs.path().ok()?;
    let program = base.join("Tailscale").join("tailscale.exe");
    program.is_file().then_some(program)
}

#[cfg(windows)]
fn ask(args: &[&str]) -> Result<Value, String> {
    let program = program().ok_or("Tailscale no esta instalado")?;
    let output = Command::new(program)
        .args(args)
        .output()
        .map_err(|error| format!("Tailscale: {error}"))?;
    serde_json::from_slice(&output.stdout).map_err(|_| "no se entiende a Tailscale".to_owned())
}

/// El nombre de este equipo, o `None` si aqui no hay Tailscale.
#[cfg(windows)]
pub fn name() -> Result<Option<String>, String> {
    if program().is_none() {
        return Ok(None);
    }
    let status = ask(&["status", "--json"])?;
    name_in(&status)
        .map(Some)
        .ok_or_else(|| "Tailscale no tiene sesion iniciada: abralo y entre".to_owned())
}

/// Comprueba que nadie la ha abierto a Internet y, si no se comparte todavia, la comparte.
#[cfg(windows)]
pub fn share() -> Result<(), String> {
    let shared = ask(&["serve", "status", "--json"])?;
    if funnel(&shared) {
        return Err(
            "Tailscale tiene activado «Funnel», que lo abre a todo Internet. Quitelo \
                    con: tailscale funnel --https=443 off"
                .to_owned(),
        );
    }
    if shared.to_string().contains(HERE) {
        return Ok(());
    }
    let program = program().ok_or("Tailscale no esta instalado")?;
    // A la vista: si falta un permiso, Tailscale ensena el enlace para darlo y espera.
    let done = Command::new(program)
        .args(["serve", "--bg", "8443"])
        .status()
        .map_err(|error| format!("Tailscale: {error}"))?;
    if done.success() {
        Ok(())
    } else {
        Err("Tailscale no quiso compartir la entrada".to_owned())
    }
}

fn name_in(status: &Value) -> Option<String> {
    let name = status["Self"]["DNSName"].as_str()?.trim_end_matches('.');
    name.ends_with(".ts.net").then(|| name.to_owned())
}

fn funnel(shared: &Value) -> bool {
    match shared {
        Value::Object(fields) => fields.iter().any(|(name, value)| {
            let on = name == "AllowFunnel"
                && value
                    .as_object()
                    .is_some_and(|ports| ports.values().any(|open| open == true));
            on || funnel(value)
        }),
        _ => false,
    }
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::*;

    #[test]
    fn the_name_comes_without_its_last_dot() {
        let status = json!({ "Self": { "DNSName": "mi-pc.tail0000.ts.net." } });
        assert_eq!(name_in(&status).as_deref(), Some("mi-pc.tail0000.ts.net"));
        assert_eq!(name_in(&json!({ "Self": { "DNSName": "" } })), None);
    }

    #[test]
    fn funnel_is_noticed_wherever_it_is() {
        let port = "mi-pc.tail0000.ts.net:443";
        assert!(!funnel(
            &json!({ "TCP": {}, "AllowFunnel": { port: false } })
        ));
        assert!(funnel(&json!({ "AllowFunnel": { port: true } })));
        let inside = json!({ "Foreground": { "x": { "AllowFunnel": { port: true } } } });
        assert!(funnel(&inside));
    }
}
