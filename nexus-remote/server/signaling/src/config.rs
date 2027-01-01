//! Configuracion del servidor, leida del entorno.
//!
//! Todo se configura por variables de entorno y **nada tiene un valor por
//! omision peligroso**: si falta el secreto de TURN, el servidor no arranca. Es
//! preferible un fallo al arrancar que un servicio en produccion con un secreto
//! vacio.
//!
//! Las variables estan documentadas en `infrastructure/docker/.env.example`.

use std::net::SocketAddr;
use std::path::PathBuf;
use std::time::Duration;

use thiserror::Error;

/// Fallos de configuracion.
#[derive(Debug, Error, PartialEq, Eq)]
pub enum ConfigError {
    /// Falta una variable obligatoria.
    #[error("falta la variable de entorno obligatoria {name}")]
    Missing {
        /// Nombre de la variable.
        name: &'static str,
    },

    /// Una variable tiene un valor que no se puede interpretar.
    #[error("la variable {name} tiene un valor invalido: {value}")]
    Invalid {
        /// Nombre de la variable.
        name: &'static str,
        /// Valor recibido.
        value: String,
    },

    /// Un secreto es demasiado corto para ser seguro.
    #[error("la variable {name} debe tener al menos {min_len} caracteres")]
    SecretTooShort {
        /// Nombre de la variable.
        name: &'static str,
        /// Longitud minima exigida.
        min_len: usize,
    },
}

/// Longitud minima del secreto compartido con Coturn.
///
/// Treinta y dos caracteres aleatorios equivalen a mas de 128 bits de entropia
/// si se generan con `openssl rand -base64 32`, que es lo que indica la guia de
/// despliegue.
pub const MIN_SECRET_LEN: usize = 32;

/// Configuracion completa del servidor de senalizacion.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Config {
    /// Direccion y puerto de escucha.
    pub bind_address: SocketAddr,
    /// URL publica del servidor, para construir invitaciones de emparejamiento.
    pub public_url: String,
    /// Secreto compartido con Coturn para derivar credenciales temporales.
    pub turn_shared_secret: String,
    /// URL de los servidores TURN que se envian al cliente.
    pub turn_urls: Vec<String>,
    /// URL de los servidores STUN que se envian al cliente.
    pub stun_urls: Vec<String>,
    /// Validez de las credenciales TURN que se emiten.
    pub credential_ttl: Duration,
    /// Testigo que debe presentar un host la primera vez que se conecta.
    ///
    /// Sin el, cualquiera podria registrar el identificador de un host antes
    /// que el propio host. Se compara en tiempo constante y no se escribe en
    /// ningun registro.
    pub host_enrollment_token: String,
    /// Si se puede confiar en la cabecera `X-Forwarded-For`.
    ///
    /// Solo debe activarse cuando el proceso esta detras de un proxy inverso
    /// propio **y no es alcanzable directamente**. Si se activa estando
    /// expuesto, cualquiera podria falsear su direccion y burlar el limite de
    /// intentos.
    pub trust_proxy_header: bool,
    /// Si desde fuera solo se entra por la red privada de Tailscale.
    ///
    /// `tailscale serve` dice quien es cada visitante. Con `Funnel`, que la abriria a todo
    /// Internet, no puede decirlo: a esos no se les atiende.
    pub tailnet_only: bool,
    /// Carpeta con la pagina del cliente web, si la sirve este proceso.
    ///
    /// Con Caddy delante no hace falta: la sirve el. Existe para montarlo todo
    /// en un PC sin instalar nada mas.
    pub web_root: Option<PathBuf>,
    /// Archivo donde recordar los hosts dados de alta. Sin el, cada reinicio
    /// del servidor vuelve a pedirles el testigo.
    pub hosts_file: Option<PathBuf>,
}

impl Config {
    /// Lee la configuracion del entorno.
    ///
    /// # Errors
    ///
    /// La variante de [`ConfigError`] que corresponda a la primera variable mal
    /// configurada.
    pub fn from_env() -> Result<Self, ConfigError> {
        Self::from_lookup(|name| std::env::var(name).ok())
    }

    /// Lee la configuracion de una fuente arbitraria.
    ///
    /// Existe para poder probar la validacion sin tocar el entorno del proceso,
    /// que es estado global y haria las pruebas dependientes del orden.
    ///
    /// # Errors
    ///
    /// Igual que [`Self::from_env`].
    pub fn from_lookup<F>(lookup: F) -> Result<Self, ConfigError>
    where
        F: Fn(&'static str) -> Option<String>,
    {
        let bind_raw = lookup("NEXUS_BIND_ADDRESS").unwrap_or_else(|| "0.0.0.0:8443".to_owned());
        let bind_address = bind_raw.parse().map_err(|_| ConfigError::Invalid {
            name: "NEXUS_BIND_ADDRESS",
            value: bind_raw.clone(),
        })?;

        let public_url = required(&lookup, "NEXUS_PUBLIC_URL")?;

        // Sin TURN no hay credenciales que derivar, de modo que el secreto
        // deja de ser obligatorio. Si se declara, se sigue exigiendo que sea
        // largo: un secreto corto es peor que ninguno, porque aparenta.
        let turn_shared_secret = lookup("NEXUS_TURN_SHARED_SECRET")
            .map(|valor| valor.trim().to_owned())
            .filter(|valor| !valor.is_empty())
            .unwrap_or_default();
        if !turn_shared_secret.is_empty() && turn_shared_secret.len() < MIN_SECRET_LEN {
            return Err(ConfigError::SecretTooShort {
                name: "NEXUS_TURN_SHARED_SECRET",
                min_len: MIN_SECRET_LEN,
            });
        }

        // Quedarse sin relay es una decision, no un descuido: hay que
        // declararla. Un servidor sin TURN funciona cuando el host se alcanza
        // directamente (tiene un puerto abierto en su router), y falla desde
        // una red movil con NAT simetrico. Exigir que se diga en voz alta
        // evita que alguien lo monte sin saberlo.
        let allow_no_relay = parse_bool(&lookup, "NEXUS_ALLOW_NO_RELAY")?;

        let turn_raw = lookup("NEXUS_TURN_URLS").unwrap_or_default();
        let turn_urls = split_urls(&turn_raw);
        if turn_urls.is_empty() && !allow_no_relay {
            return Err(ConfigError::Invalid {
                name: "NEXUS_TURN_URLS",
                value: "sin servidores TURN. Si es a proposito porque el equipo \
                        se alcanza directamente, declare NEXUS_ALLOW_NO_RELAY=true"
                    .to_owned(),
            });
        }

        // Con TURN declarado, el secreto es obligatorio: sin el no se pueden
        // derivar credenciales, y Coturn rechazaria a todo el mundo.
        if !turn_urls.is_empty() && turn_shared_secret.is_empty() {
            return Err(ConfigError::Missing {
                name: "NEXUS_TURN_SHARED_SECRET",
            });
        }

        let stun_urls = lookup("NEXUS_STUN_URLS")
            .map(|raw| split_urls(&raw))
            .unwrap_or_default();

        let host_enrollment_token = required(&lookup, "NEXUS_HOST_ENROLLMENT_TOKEN")?;
        if host_enrollment_token.len() < MIN_SECRET_LEN {
            return Err(ConfigError::SecretTooShort {
                name: "NEXUS_HOST_ENROLLMENT_TOKEN",
                min_len: MIN_SECRET_LEN,
            });
        }
        if !turn_shared_secret.is_empty() && host_enrollment_token == turn_shared_secret {
            return Err(ConfigError::Invalid {
                name: "NEXUS_HOST_ENROLLMENT_TOKEN",
                value: "no puede ser igual al secreto de TURN".to_owned(),
            });
        }

        let trust_proxy_header = parse_bool(&lookup, "NEXUS_TRUST_PROXY_HEADER")?;
        let tailnet_only = parse_bool(&lookup, "NEXUS_TAILNET_ONLY")?;

        let ttl_secs = match lookup("NEXUS_CREDENTIAL_TTL_SECS") {
            Some(raw) => raw.parse::<u64>().map_err(|_| ConfigError::Invalid {
                name: "NEXUS_CREDENTIAL_TTL_SECS",
                value: raw,
            })?,
            None => crate::turn::DEFAULT_CREDENTIAL_TTL.as_secs(),
        };
        if ttl_secs == 0 {
            return Err(ConfigError::Invalid {
                name: "NEXUS_CREDENTIAL_TTL_SECS",
                value: "0".to_owned(),
            });
        }

        // Una carpeta mal escrita se veria mas tarde como una pagina que no
        // existe, sin nada que explicara por que.
        let web_root = match lookup("NEXUS_WEB_ROOT").filter(|v| !v.trim().is_empty()) {
            Some(raw) => {
                let root = PathBuf::from(raw.trim());
                if !root.join("index.html").is_file() {
                    return Err(ConfigError::Invalid {
                        name: "NEXUS_WEB_ROOT",
                        value: format!("en {raw} no esta la pagina (index.html)"),
                    });
                }
                Some(root)
            }
            None => None,
        };

        let hosts_file = lookup("NEXUS_HOSTS_FILE")
            .filter(|v| !v.trim().is_empty())
            .map(|raw| PathBuf::from(raw.trim()));

        Ok(Self {
            bind_address,
            public_url,
            turn_shared_secret,
            turn_urls,
            stun_urls,
            credential_ttl: Duration::from_secs(ttl_secs),
            host_enrollment_token,
            trust_proxy_header,
            tailnet_only,
            web_root,
            hosts_file,
        })
    }
}

/// Lee una variable de si o no. Ausente cuenta como `false`.
///
/// Un valor que no sea claramente uno u otro se rechaza en lugar de
/// interpretarse: "quiza" no es una respuesta valida a una pregunta de
/// seguridad.
fn parse_bool<F>(lookup: &F, name: &'static str) -> Result<bool, ConfigError>
where
    F: Fn(&'static str) -> Option<String>,
{
    match lookup(name) {
        None => Ok(false),
        // Una variable presente pero vacia cuenta como ausente: es lo que
        // deja `docker compose` cuando el `.env` no la define.
        Some(raw) => match raw.trim().to_ascii_lowercase().as_str() {
            "true" | "1" | "yes" | "si" => Ok(true),
            "" | "false" | "0" | "no" => Ok(false),
            _ => Err(ConfigError::Invalid { name, value: raw }),
        },
    }
}

fn required<F>(lookup: &F, name: &'static str) -> Result<String, ConfigError>
where
    F: Fn(&'static str) -> Option<String>,
{
    lookup(name)
        .map(|v| v.trim().to_owned())
        .filter(|v| !v.is_empty())
        .ok_or(ConfigError::Missing { name })
}

fn split_urls(raw: &str) -> Vec<String> {
    raw.split(',')
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_owned)
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::HashMap;

    fn base_env() -> HashMap<&'static str, String> {
        HashMap::from([
            (
                "NEXUS_PUBLIC_URL",
                "wss://nexus.example/signaling".to_owned(),
            ),
            ("NEXUS_TURN_SHARED_SECRET", "a".repeat(MIN_SECRET_LEN)),
            (
                "NEXUS_TURN_URLS",
                "turn:turn.nexus.example:3478?transport=udp".to_owned(),
            ),
            ("NEXUS_HOST_ENROLLMENT_TOKEN", "t".repeat(MIN_SECRET_LEN)),
        ])
    }

    fn load(env: &HashMap<&'static str, String>) -> Result<Config, ConfigError> {
        Config::from_lookup(|name| env.get(name).cloned())
    }

    #[test]
    fn a_web_folder_without_the_page_is_refused() {
        let mut env = base_env();
        assert_eq!(load(&env).expect("carga").web_root, None);
        env.insert("NEXUS_WEB_ROOT", "/no/existe".to_owned());
        assert!(matches!(
            load(&env).unwrap_err(),
            ConfigError::Invalid {
                name: "NEXUS_WEB_ROOT",
                ..
            }
        ));
    }

    #[test]
    fn the_enrollment_token_is_mandatory() {
        let mut env = base_env();
        env.remove("NEXUS_HOST_ENROLLMENT_TOKEN");
        assert_eq!(
            load(&env).unwrap_err(),
            ConfigError::Missing {
                name: "NEXUS_HOST_ENROLLMENT_TOKEN"
            }
        );
    }

    #[test]
    fn a_short_enrollment_token_is_refused() {
        let mut env = base_env();
        env.insert("NEXUS_HOST_ENROLLMENT_TOKEN", "corto".to_owned());
        assert_eq!(
            load(&env).unwrap_err(),
            ConfigError::SecretTooShort {
                name: "NEXUS_HOST_ENROLLMENT_TOKEN",
                min_len: MIN_SECRET_LEN
            }
        );
    }

    #[test]
    fn reusing_the_turn_secret_as_enrollment_token_is_refused() {
        // Dos secretos con proposito distinto no deben ser el mismo valor: si
        // uno se filtra, el otro no debe caer con el.
        let mut env = base_env();
        let shared = "x".repeat(MIN_SECRET_LEN);
        env.insert("NEXUS_TURN_SHARED_SECRET", shared.clone());
        env.insert("NEXUS_HOST_ENROLLMENT_TOKEN", shared);
        assert!(matches!(
            load(&env).unwrap_err(),
            ConfigError::Invalid {
                name: "NEXUS_HOST_ENROLLMENT_TOKEN",
                ..
            }
        ));
    }

    #[test]
    fn the_proxy_header_is_not_trusted_by_default() {
        // Confiar por omision permitiria falsear la direccion de origen y
        // burlar el limite de intentos.
        assert!(!load(&base_env()).expect("carga").trust_proxy_header);
    }

    #[test]
    fn the_proxy_header_can_be_trusted_explicitly() {
        for value in ["true", "1", "yes", "si", "TRUE"] {
            let mut env = base_env();
            env.insert("NEXUS_TRUST_PROXY_HEADER", value.to_owned());
            assert!(
                load(&env).expect("carga").trust_proxy_header,
                "{value} deberia activarlo"
            );
        }
        for value in ["false", "0", "no"] {
            let mut env = base_env();
            env.insert("NEXUS_TRUST_PROXY_HEADER", value.to_owned());
            assert!(!load(&env).expect("carga").trust_proxy_header);
        }
    }

    #[test]
    fn an_unclear_proxy_header_setting_is_refused() {
        // "quiza" no es una respuesta valida a una pregunta de seguridad.
        let mut env = base_env();
        env.insert("NEXUS_TRUST_PROXY_HEADER", "quiza".to_owned());
        assert!(matches!(
            load(&env).unwrap_err(),
            ConfigError::Invalid {
                name: "NEXUS_TRUST_PROXY_HEADER",
                ..
            }
        ));
    }

    #[test]
    fn a_minimal_valid_environment_loads() {
        let config = load(&base_env()).expect("deberia cargar");
        assert_eq!(config.bind_address.port(), 8443);
        assert_eq!(config.turn_urls.len(), 1);
        assert!(config.stun_urls.is_empty());
        assert_eq!(config.credential_ttl, crate::turn::DEFAULT_CREDENTIAL_TTL);
    }

    #[test]
    fn the_public_url_is_mandatory() {
        let mut env = base_env();
        env.remove("NEXUS_PUBLIC_URL");
        assert_eq!(
            load(&env).unwrap_err(),
            ConfigError::Missing {
                name: "NEXUS_PUBLIC_URL"
            }
        );
    }

    #[test]
    fn the_turn_secret_is_mandatory() {
        let mut env = base_env();
        env.remove("NEXUS_TURN_SHARED_SECRET");
        assert_eq!(
            load(&env).unwrap_err(),
            ConfigError::Missing {
                name: "NEXUS_TURN_SHARED_SECRET"
            }
        );
    }

    #[test]
    fn a_short_turn_secret_is_refused() {
        let mut env = base_env();
        env.insert("NEXUS_TURN_SHARED_SECRET", "corto".to_owned());
        assert_eq!(
            load(&env).unwrap_err(),
            ConfigError::SecretTooShort {
                name: "NEXUS_TURN_SHARED_SECRET",
                min_len: MIN_SECRET_LEN
            }
        );
    }

    #[test]
    fn whitespace_only_values_count_as_missing() {
        let mut env = base_env();
        env.insert("NEXUS_PUBLIC_URL", "   ".to_owned());
        assert_eq!(
            load(&env).unwrap_err(),
            ConfigError::Missing {
                name: "NEXUS_PUBLIC_URL"
            }
        );
    }

    #[test]
    fn con_turn_declarado_el_secreto_sigue_siendo_obligatorio() {
        // Sin el no se pueden derivar credenciales y Coturn rechazaria a todos.
        let mut env = base_env();
        env.remove("NEXUS_TURN_SHARED_SECRET");
        assert_eq!(
            load(&env).unwrap_err(),
            ConfigError::Missing {
                name: "NEXUS_TURN_SHARED_SECRET"
            }
        );
    }

    #[test]
    fn quedarse_sin_relay_por_descuido_se_rechaza() {
        let mut env = base_env();
        env.insert("NEXUS_TURN_URLS", ",  ,".to_owned());
        let error = load(&env).unwrap_err();
        assert!(
            matches!(
                error,
                ConfigError::Invalid {
                    name: "NEXUS_TURN_URLS",
                    ..
                }
            ),
            "{error:?}"
        );
        assert!(
            error.to_string().contains("NEXUS_ALLOW_NO_RELAY"),
            "el error debe decir como declararlo a proposito: {error}"
        );
    }

    #[test]
    fn quedarse_sin_relay_a_proposito_se_admite() {
        // Es el montaje de quien aloja el servidor en su propio PC: el equipo
        // se alcanza directamente y no hay nada que retransmitir.
        let mut env = base_env();
        env.remove("NEXUS_TURN_URLS");
        env.remove("NEXUS_TURN_SHARED_SECRET");
        env.insert("NEXUS_ALLOW_NO_RELAY", "true".to_owned());

        let config = load(&env).expect("deberia cargar");
        assert!(config.turn_urls.is_empty());
        assert!(config.turn_shared_secret.is_empty());
    }

    #[test]
    fn sin_relay_el_secreto_de_turn_deja_de_hacer_falta() {
        let mut env = base_env();
        env.remove("NEXUS_TURN_SHARED_SECRET");
        env.remove("NEXUS_TURN_URLS");
        env.insert("NEXUS_ALLOW_NO_RELAY", "si".to_owned());
        load(&env).expect("sin TURN no hay secreto que exigir");
    }

    #[test]
    fn un_secreto_de_turn_corto_sigue_siendo_un_error() {
        // Peor que no tenerlo: aparenta proteger y no protege.
        let mut env = base_env();
        env.insert("NEXUS_TURN_SHARED_SECRET", "corto".to_owned());
        env.insert("NEXUS_ALLOW_NO_RELAY", "true".to_owned());
        assert!(matches!(
            load(&env).unwrap_err(),
            ConfigError::SecretTooShort { .. }
        ));
    }

    #[test]
    fn un_valor_poco_claro_en_la_renuncia_al_relay_se_rechaza() {
        let mut env = base_env();
        env.insert("NEXUS_ALLOW_NO_RELAY", "quiza".to_owned());
        assert!(matches!(
            load(&env).unwrap_err(),
            ConfigError::Invalid {
                name: "NEXUS_ALLOW_NO_RELAY",
                ..
            }
        ));
    }

    #[test]
    fn url_lists_are_split_and_trimmed() {
        let mut env = base_env();
        env.insert(
            "NEXUS_TURN_URLS",
            " turn:a:3478 , turns:b:5349 ,".to_owned(),
        );
        env.insert("NEXUS_STUN_URLS", "stun:c:3478,stun:d:3478".to_owned());
        let config = load(&env).expect("carga");
        assert_eq!(config.turn_urls, vec!["turn:a:3478", "turns:b:5349"]);
        assert_eq!(config.stun_urls, vec!["stun:c:3478", "stun:d:3478"]);
    }

    #[test]
    fn a_malformed_bind_address_is_refused() {
        let mut env = base_env();
        env.insert("NEXUS_BIND_ADDRESS", "no-es-una-direccion".to_owned());
        assert!(matches!(
            load(&env).unwrap_err(),
            ConfigError::Invalid {
                name: "NEXUS_BIND_ADDRESS",
                ..
            }
        ));
    }

    #[test]
    fn a_custom_bind_address_is_honoured() {
        let mut env = base_env();
        env.insert("NEXUS_BIND_ADDRESS", "127.0.0.1:9000".to_owned());
        assert_eq!(load(&env).expect("carga").bind_address.port(), 9000);
    }

    #[test]
    fn a_zero_credential_ttl_is_refused() {
        let mut env = base_env();
        env.insert("NEXUS_CREDENTIAL_TTL_SECS", "0".to_owned());
        assert!(matches!(
            load(&env).unwrap_err(),
            ConfigError::Invalid {
                name: "NEXUS_CREDENTIAL_TTL_SECS",
                ..
            }
        ));
    }

    #[test]
    fn a_non_numeric_credential_ttl_is_refused() {
        let mut env = base_env();
        env.insert("NEXUS_CREDENTIAL_TTL_SECS", "doce horas".to_owned());
        assert!(matches!(
            load(&env).unwrap_err(),
            ConfigError::Invalid {
                name: "NEXUS_CREDENTIAL_TTL_SECS",
                ..
            }
        ));
    }

    #[test]
    fn a_custom_credential_ttl_is_honoured() {
        let mut env = base_env();
        env.insert("NEXUS_CREDENTIAL_TTL_SECS", "1800".to_owned());
        assert_eq!(
            load(&env).expect("carga").credential_ttl,
            Duration::from_secs(1_800)
        );
    }
}
