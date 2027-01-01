//! Rutas HTTP del servidor de senalizacion.
//!
//! # Estado de implementacion
//!
//! Lo que esta implementado:
//!
//! - `GET /health`: sonda para el orquestador y el balanceador.
//! - `GET /v1/info`: version del servicio y del protocolo, para que un cliente
//!   sepa si puede hablar con este servidor antes de intentar autenticarse.
//!
//! - `GET /v1/signaling`: el WebSocket de senalizacion, con autenticacion de
//!   dispositivo, enrutado entre pares y reenvio de la negociacion WebRTC. Ver
//!   [`crate::ws`].
//!
//! - El resto de rutas, solo si se configura `NEXUS_WEB_ROOT`: la pagina del
//!   cliente web.
//!
//! No hay ninguna ruta de administracion. Es deliberado: una interfaz de
//! administracion alcanzable desde Internet es justo lo que este servidor no
//! debe tener. El registro de conexiones se consulta en la maquina.

use std::sync::Arc;

use axum::Router;
use axum::extract::{Request, State};
use axum::http::header::{
    CACHE_CONTROL, CONTENT_SECURITY_POLICY, IF_MODIFIED_SINCE, REFERRER_POLICY,
    X_CONTENT_TYPE_OPTIONS,
};
use axum::http::{HeaderMap, HeaderValue, StatusCode};
use axum::middleware::{Next, from_fn_with_state, map_request};
use axum::response::{IntoResponse, Response};
use axum::routing::get;
use serde::Serialize;
use tower_http::services::ServeDir;
use tower_http::set_header::SetResponseHeaderLayer;

use crate::state::AppState;

/// Respuesta de la sonda de salud.
#[derive(Debug, Serialize, PartialEq, Eq)]
pub struct Health {
    /// Siempre `"ok"` si el proceso responde.
    pub status: &'static str,
    /// Segundos que lleva el proceso en marcha.
    pub uptime_secs: u64,
}

/// Respuesta con la informacion del servicio.
#[derive(Debug, Serialize, PartialEq, Eq)]
pub struct ServiceInfo {
    /// Nombre del producto.
    pub product: &'static str,
    /// Version del servidor.
    pub version: &'static str,
    /// Version del protocolo que implementa.
    pub protocol_version: u16,
    /// Version minima del protocolo con la que sabe hablar.
    pub min_protocol_version: u16,
    /// Si hay al menos un servidor TURN configurado.
    pub relay_configured: bool,
    /// Rutas que todavia no estan implementadas.
    ///
    /// Se publican a proposito: un cliente puede comprobar que le falta algo
    /// antes de intentarlo, en lugar de descubrirlo con un `404` opaco.
    pub pending_endpoints: Vec<&'static str>,
    /// Si el servidor lleva peticiones de emparejamiento hasta el host.
    ///
    /// Solo las lleva: quien autoriza es una persona delante del PC. Ver
    /// `docs/architecture/ADR-0010-emparejamiento-por-red.md`.
    pub pairing_requests: bool,
}

/// Construye el enrutador del servicio.
pub fn router(state: Arc<AppState>) -> Router {
    let web = state.config.web_root.as_deref().map(web_page);
    let router = Router::new()
        .route("/health", get(health))
        .route("/v1/info", get(info))
        .route("/v1/signaling", get(crate::ws::handler));
    match web {
        Some(web) => router.fallback_service(web),
        None => router,
    }
    .layer(from_fn_with_state(Arc::clone(&state), only_the_tailnet))
    .with_state(state)
}

/// Con `tailnet_only`, rechaza a quien llega de fuera sin que Tailscale diga quien es.
///
/// Las cabeceras no se pueden falsear desde fuera: Tailscale borra las que traiga el
/// visitante. Quien no trae ninguna es un programa de este mismo equipo, como el host.
async fn only_the_tailnet(
    State(state): State<Arc<AppState>>,
    request: Request,
    next: Next,
) -> Response {
    if state.config.tailnet_only && is_stranger(request.headers()) {
        tracing::warn!("rechazado alguien que no viene de la red privada: revise Funnel");
        return StatusCode::FORBIDDEN.into_response();
    }
    next.run(request).await
}

/// Lo que la pagina puede hacer: ejecutar su propio codigo y hablar con un
/// servidor de senalizacion. Es la misma politica que pone Caddy, salvo que aqui
/// se admite el servidor de esta misma maquina sin TLS.
const WEB_POLICY: &str = "default-src 'none'; script-src 'self'; style-src 'unsafe-inline'; \
     img-src 'self' data:; connect-src 'self' wss: ws://127.0.0.1:* ws://localhost:*; \
     base-uri 'none'; form-action 'none'; frame-ancestors 'none'";

/// Sirve la pagina del cliente web, y nada fuera de su carpeta.
fn web_page(root: &std::path::Path) -> Router {
    let header =
        |name, value| SetResponseHeaderLayer::overriding(name, HeaderValue::from_static(value));
    Router::new()
        .fallback_service(ServeDir::new(root))
        .layer(header(CONTENT_SECURITY_POLICY, WEB_POLICY))
        .layer(header(X_CONTENT_TYPE_OPTIONS, "nosniff"))
        .layer(header(REFERRER_POLICY, "no-referrer"))
        // Una pagina vieja guardada se quedaria sin las correcciones.
        .layer(header(CACHE_CONTROL, "no-cache"))
        // Tampoco vale preguntar "¿ha cambiado desde tal fecha?": al volver a una
        // version anterior, sus archivos son mas viejos que los guardados, y el
        // navegador se quedaria con la que se acaba de quitar.
        .layer(map_request(|mut peticion: Request| async move {
            peticion.headers_mut().remove(IF_MODIFIED_SINCE);
            peticion
        }))
}

fn is_stranger(headers: &HeaderMap) -> bool {
    headers.contains_key("tailscale-funnel-request")
        || (headers.contains_key("x-forwarded-for")
            && !headers.contains_key("tailscale-user-login"))
}

async fn health(State(state): State<Arc<AppState>>) -> impl IntoResponse {
    (
        StatusCode::OK,
        axum::Json(Health {
            status: "ok",
            uptime_secs: state.uptime().as_secs(),
        }),
    )
}

async fn info(State(state): State<Arc<AppState>>) -> impl IntoResponse {
    (
        StatusCode::OK,
        axum::Json(ServiceInfo {
            product: nexus_core::PRODUCT_NAME,
            version: env!("CARGO_PKG_VERSION"),
            protocol_version: nexus_core::PROTOCOL_VERSION,
            min_protocol_version: nexus_core::MIN_SUPPORTED_PROTOCOL,
            relay_configured: !state.config.turn_urls.is_empty(),
            pending_endpoints: vec![],
            pairing_requests: true,
        }),
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::config::Config;
    use axum::body::Body;
    use axum::http::Request;
    use tower::ServiceExt;

    fn state() -> Arc<AppState> {
        let config = Config::from_lookup(|name| match name {
            "NEXUS_PUBLIC_URL" => Some("wss://nexus.example/signaling".to_owned()),
            "NEXUS_TURN_SHARED_SECRET" => Some("s".repeat(32)),
            "NEXUS_TURN_URLS" => Some("turn:turn.nexus.example:3478".to_owned()),
            "NEXUS_HOST_ENROLLMENT_TOKEN" => Some("t".repeat(32)),
            _ => None,
        })
        .expect("configuracion de prueba valida");
        Arc::new(AppState::new(config))
    }

    async fn get_json(path: &str) -> (StatusCode, serde_json::Value) {
        let response = router(state())
            .oneshot(
                Request::builder()
                    .uri(path)
                    .body(Body::empty())
                    .expect("peticion"),
            )
            .await
            .expect("respuesta");
        let status = response.status();
        let bytes = axum::body::to_bytes(response.into_body(), 64 * 1024)
            .await
            .expect("cuerpo legible");
        // Un cuerpo que no es JSON (el rechazo del canal de senalizacion es
        // texto plano) se devuelve como nulo en lugar de hacer fallar la
        // prueba: lo que se comprueba en esos casos es el codigo de estado.
        let value = serde_json::from_slice(&bytes).unwrap_or(serde_json::Value::Null);
        (status, value)
    }

    #[tokio::test]
    async fn health_reports_ok() {
        let (status, body) = get_json("/health").await;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(body["status"], "ok");
        assert!(body["uptime_secs"].is_u64());
    }

    #[tokio::test]
    async fn info_reports_the_protocol_version() {
        let (status, body) = get_json("/v1/info").await;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(body["product"], nexus_core::PRODUCT_NAME);
        assert_eq!(body["protocol_version"], nexus_core::PROTOCOL_VERSION);
        assert_eq!(body["relay_configured"], true);
    }

    #[tokio::test]
    async fn info_no_longer_declares_the_signaling_endpoint_as_pending() {
        let (_, body) = get_json("/v1/info").await;
        let pending = body["pending_endpoints"].as_array().expect("lista");
        assert!(
            !pending.iter().any(|v| v == "/v1/signaling"),
            "el canal ya existe: no debe figurar como pendiente: {pending:?}"
        );
    }

    #[tokio::test]
    async fn info_declares_that_pairing_requests_are_carried() {
        let (_, body) = get_json("/v1/info").await;
        assert_eq!(body["pairing_requests"], true);
    }

    #[tokio::test]
    async fn the_signaling_endpoint_exists_and_demands_a_websocket() {
        // Una peticion HTTP normal contra el canal no sirve: hace falta la
        // mejora a WebSocket. Lo que importa es que ya no es un 404.
        let (status, _) = get_json("/v1/signaling").await;
        assert_ne!(status, StatusCode::NOT_FOUND);
        assert!(
            status.is_client_error(),
            "sin cabeceras de WebSocket debe rechazarse: {status}"
        );
    }

    #[tokio::test]
    async fn there_is_no_administration_route() {
        for path in [
            "/admin",
            "/v1/admin",
            "/v1/audit",
            "/v1/devices",
            "/metrics",
        ] {
            let (status, _) = get_json(path).await;
            assert_eq!(
                status,
                StatusCode::NOT_FOUND,
                "{path} no debe existir: una interfaz de administracion no debe                  quedar expuesta a Internet"
            );
        }
    }

    #[tokio::test]
    async fn going_back_to_an_older_page_reaches_the_browser() {
        let dir = tempfile::tempdir().expect("carpeta");
        std::fs::write(dir.path().join("index.html"), "la de antes").expect("escribe");
        let mut state = state();
        Arc::get_mut(&mut state).expect("unico").config.web_root = Some(dir.path().into());

        // El navegador guarda una mas nueva que la que hay ahora en la carpeta.
        let response = router(state)
            .oneshot(
                Request::builder()
                    .uri("/")
                    .header(IF_MODIFIED_SINCE, "Fri, 01 Jan 2100 00:00:00 GMT")
                    .body(Body::empty())
                    .expect("peticion"),
            )
            .await
            .expect("respuesta");
        assert_eq!(response.status(), StatusCode::OK);
    }

    #[tokio::test]
    async fn the_page_is_served_only_from_its_folder() {
        let dir = tempfile::tempdir().expect("carpeta");
        let root = dir.path().join("web");
        std::fs::create_dir(&root).expect("crea");
        std::fs::write(root.join("index.html"), "la pagina").expect("escribe");
        std::fs::write(dir.path().join("secreto.txt"), "no").expect("escribe");

        let mut state = state();
        Arc::get_mut(&mut state).expect("unico").config.web_root = Some(root);
        let pedir = |path: &'static str| {
            router(Arc::clone(&state)).oneshot(
                Request::builder()
                    .uri(path)
                    .body(Body::empty())
                    .expect("peticion"),
            )
        };

        let pagina = pedir("/").await.expect("respuesta");
        assert_eq!(pagina.status(), StatusCode::OK);
        assert_eq!(pagina.headers()[CONTENT_SECURITY_POLICY], WEB_POLICY);
        for fuera in ["/../secreto.txt", "/%2e%2e/secreto.txt", "/admin"] {
            let respuesta = pedir(fuera).await.expect("respuesta");
            assert_eq!(respuesta.status(), StatusCode::NOT_FOUND, "{fuera}");
        }
        assert_eq!(
            pedir("/health").await.expect("respuesta").status(),
            StatusCode::OK
        );
    }

    #[tokio::test]
    async fn unknown_routes_return_not_found() {
        let (status, _) = get_json("/admin").await;
        assert_eq!(status, StatusCode::NOT_FOUND);
    }

    #[tokio::test]
    async fn from_outside_only_the_private_network_gets_in() {
        let status = async |only: bool, headers: &[(&'static str, &'static str)]| {
            let mut state = state();
            Arc::get_mut(&mut state).expect("unico").config.tailnet_only = only;
            let mut request = Request::builder().uri("/health");
            for (name, value) in headers {
                request = request.header(*name, *value);
            }
            let request = request.body(Body::empty()).expect("peticion");
            router(state)
                .oneshot(request)
                .await
                .expect("respuesta")
                .status()
        };
        let from = ("x-forwarded-for", "100.64.0.2");
        let who = ("tailscale-user-login", "persona@example.com");
        let funnel = ("tailscale-funnel-request", "?1");

        // El host de este equipo, y un telefono de la red privada.
        assert_eq!(status(true, &[]).await, StatusCode::OK);
        assert_eq!(status(true, &[from, who]).await, StatusCode::OK);
        // Alguien de Internet, lo diga Tailscale o no.
        assert_eq!(status(true, &[from, funnel]).await, StatusCode::FORBIDDEN);
        assert_eq!(status(true, &[from]).await, StatusCode::FORBIDDEN);
        assert_eq!(status(true, &[funnel]).await, StatusCode::FORBIDDEN);
        // Con otro proxy delante, como hasta ahora.
        assert_eq!(status(false, &[from]).await, StatusCode::OK);
    }
}
