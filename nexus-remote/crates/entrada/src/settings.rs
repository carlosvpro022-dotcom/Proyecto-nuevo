//! Como se configura: casi nada se puede elegir.

use std::path::Path;

use nexus_signaling::Config;
use rand::RngExt as _;

/// Solo en este equipo. Lo de fuera llega por Tailscale.
const ADDRESS: &str = "127.0.0.1:8443";

/// El nombre de este equipo en la red privada: `--nombre mi-pc.tailXXXX.ts.net`.
pub fn name(mut args: impl Iterator<Item = String>) -> Result<String, String> {
    let (Some(option), Some(name), None) = (args.next(), args.next(), args.next()) else {
        return Err("falta --nombre".to_owned());
    };
    let label = |part: &str| {
        let bytes = part.as_bytes();
        !part.is_empty()
            && !part.starts_with('-')
            && !part.ends_with('-')
            && bytes
                .iter()
                .all(|b| b.is_ascii_alphanumeric() || *b == b'-')
    };
    if option == "--nombre" && name.ends_with(".ts.net") && name.split('.').all(label) {
        Ok(name)
    } else {
        Err(format!("«{name}» no es un nombre de Tailscale"))
    }
}

/// La configuracion del servidor.
pub fn config(name: &str, web: &Path, folder: &Path) -> Result<Config, String> {
    // Nadie mas que el equipo que apunto el instalador en `hosts.json`: el testigo con el
    // que se daria de alta otro cambia en cada arranque y no lo conoce nadie.
    let mut random = rand::rng();
    let (one, two): (u128, u128) = (random.random(), random.random());
    let token = format!("{one:032x}{two:032x}");
    let path = |path: &Path| Some(path.to_string_lossy().into_owned());
    Config::from_lookup(|what| match what {
        "NEXUS_BIND_ADDRESS" => Some(ADDRESS.to_owned()),
        "NEXUS_PUBLIC_URL" => Some(format!("wss://{name}/v1/signaling")),
        "NEXUS_ALLOW_NO_RELAY" | "NEXUS_TRUST_PROXY_HEADER" | "NEXUS_TAILNET_ONLY" => {
            Some("true".to_owned())
        }
        "NEXUS_WEB_ROOT" => path(web),
        "NEXUS_HOSTS_FILE" => path(&folder.join("hosts.json")),
        "NEXUS_HOST_ENROLLMENT_TOKEN" => Some(token.clone()),
        _ => None,
    })
    .map_err(|error| error.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn given(args: &[&str]) -> Result<String, String> {
        name(args.iter().map(|&arg| arg.to_owned()))
    }

    #[test]
    fn only_a_private_name_is_accepted() {
        assert!(given(&["--nombre", "mi-pc.tail0000.ts.net"]).is_ok());
        for wrong in [
            "casa.duckdns.org",
            "ts.net/x.ts.net",
            "a b.ts.net",
            "-a.ts.net",
            ".ts.net",
        ] {
            assert!(given(&["--nombre", wrong]).is_err(), "{wrong}");
        }
        assert!(given(&["--nombre"]).is_err());
        assert!(given(&["--nombre", "a.ts.net", "--otra"]).is_err());
    }

    #[test]
    fn it_listens_only_here_and_forgets_its_token() {
        // La pagina tiene que existir: vale la de verdad, sin compilar.
        let web = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../apps/web-client");
        let open = || config("mi-pc.tail0000.ts.net", &web, Path::new("datos")).unwrap();
        let config = open();
        assert!(config.bind_address.ip().is_loopback());
        assert!(config.tailnet_only);
        assert!(config.turn_urls.is_empty() && config.stun_urls.is_empty());
        assert_ne!(config.host_enrollment_token, open().host_enrollment_token);
    }
}
