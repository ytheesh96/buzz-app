//! Private iroh route to a community's relay host.
//!
//! A community may carry an `iroh` route: the endpoint address of a buzz-host
//! iroh gateway (`buzz-host-iroh gateway`) that pipes raw bytes to the relay's
//! TLS front door. Native clients that talk to a relay host are built through
//! this module, so for a routed host only the first hop changes: the TCP
//! connection goes to the loopback port of an [`iroh_tunnel::RawTunnel`]
//! instead of the address public DNS returns. The URL, `Host`, TLS server name
//! and certificate check all stay on the relay's name, so NIP-42, NIP-98 and
//! Blossom auth see exactly what they see today.
//!
//! When the gateway can't be reached, the host resolves through DNS as before
//! (and is retried over iroh after [`RETRY_AFTER`]). A host without a route
//! never touches iroh.
//!
//! Every connection to a routed host logs which way it went, on stderr with a
//! `[relay-route]` prefix: `via iroh` (and the iroh path) or `via DNS` (and
//! why). Hosts without a route log nothing.
//!
//! Without a UI, a route can be set at launch with `BUZZ_RELAY_IROH_ROUTES`
//! (see [`ENV`]); it isn't saved and wins over the saved route.
//!
//! Routes cover the relay's default HTTPS port, the only one a community
//! origin uses. reqwest's resolver hook doesn't see the port, so a URL with an
//! explicit non-default port on a routed host would not reach the relay; the
//! app never builds one.

use std::collections::HashMap;
use std::net::SocketAddr;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, Instant};

use iroh::{EndpointAddr, RelayMode};
use serde::{Deserialize, Serialize};
use tokio::net::TcpStream;
use tokio_tungstenite::tungstenite::{
    self, client::IntoClientRequest, handshake::client::Response, protocol::WebSocketConfig,
};
use tokio_tungstenite::{Connector, MaybeTlsStream, WebSocketStream};

use crate::iroh_tunnel::{self, RawTunnel};

/// Port of a community origin (`https://<name>`), the one a route covers.
const ROUTED_PORT: u16 = 443;
/// How long to wait for the gateway before falling back to DNS.
const DIAL_TIMEOUT: Duration = Duration::from_secs(5);
/// After a failed dial, DNS is used without trying iroh for this long.
const RETRY_AFTER: Duration = Duration::from_secs(30);
const FILE: &str = "relay-iroh-routes.json";
/// Launch-time routes, not saved: `<relay host>=<endpointAddr>[@<alpn>]`,
/// comma-separated. The address is the gateway's base64url `EndpointAddr`.
const ENV: &str = "BUZZ_RELAY_IROH_ROUTES";
const LOG: &str = "[relay-route]";
const MAX_ROUTES: usize = 64;

/// A community's private route, in the shape of a machine's `iroh` route.
#[derive(Serialize, Deserialize, Clone, Debug, PartialEq, Eq)]
#[serde(tag = "type", rename_all = "lowercase")]
pub(crate) enum Route {
    Iroh {
        #[serde(rename = "nodeId")]
        node_id: String,
        #[serde(rename = "endpointAddr")]
        endpoint_addr: String,
        /// `buzz-gateway/tls/1` (the default) or `buzz-host/ws/1`, for a
        /// gateway started without `--alpn`.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        alpn: Option<String>,
    },
}

#[derive(Serialize, Deserialize, Default)]
struct Stored {
    /// Relay host name → route.
    routes: HashMap<String, Route>,
}

struct Host {
    route: Route,
    addr: EndpointAddr,
    alpn: &'static [u8],
    /// Set from `ENV` for this run only: never written to the file.
    launch_only: bool,
    state: tokio::sync::Mutex<State>,
}

#[derive(Default)]
struct State {
    tunnel: Option<RawTunnel>,
    retry_at: Option<Instant>,
}

/// Relay hosts with an iroh route, and their tunnels.
pub(crate) struct Routes {
    file: Mutex<Option<PathBuf>>,
    hosts: Mutex<HashMap<String, Arc<Host>>>,
    endpoint: tokio::sync::OnceCell<iroh::Endpoint>,
    /// `None`: the local relay policy (`BUZZ_MESH_IROH_RELAYS`).
    relay_mode: Option<RelayMode>,
    port: u16,
    dial_timeout: Duration,
}

impl Routes {
    fn new(relay_mode: Option<RelayMode>, port: u16, dial_timeout: Duration) -> Self {
        Self {
            file: Mutex::default(),
            hosts: Mutex::default(),
            endpoint: tokio::sync::OnceCell::new(),
            relay_mode,
            port,
            dial_timeout,
        }
    }

    /// The app's routes; empty until [`load`] runs.
    fn global() -> &'static Self {
        static ROUTES: OnceLock<Routes> = OnceLock::new();
        ROUTES.get_or_init(|| Self::new(None, ROUTED_PORT, DIAL_TIMEOUT))
    }

    fn read(&self, file: PathBuf) {
        let stored: Stored = match std::fs::read(&file) {
            Ok(bytes) => serde_json::from_slice(&bytes).unwrap_or_else(|error| {
                eprintln!("Ignoring unreadable relay iroh routes: {error}");
                Stored::default()
            }),
            Err(_) => Stored::default(),
        };
        let mut hosts = self.hosts.lock().unwrap();
        for (name, route) in stored.routes.into_iter().take(MAX_ROUTES) {
            match host(&route) {
                Ok(host) => {
                    eprintln!("{LOG} {name}: saved route to gateway {}", route.node_id());
                    hosts.insert(name, Arc::new(host));
                }
                Err(error) => eprintln!("{LOG} {name}: ignoring saved route: {error}"),
            }
        }
        *self.file.lock().unwrap() = Some(file);
    }

    /// Applies launch-time routes (`ENV`) over the saved ones.
    fn launch_routes(&self, raw: &str) {
        for item in raw
            .split(',')
            .map(str::trim)
            .filter(|item| !item.is_empty())
        {
            let parsed = (|| {
                let (name, rest) = item
                    .split_once('=')
                    .ok_or("expected <relay host>=<endpointAddr>[@<alpn>]")?;
                let name = origin_host(&format!("https://{}", name.trim()))?;
                let (endpoint_addr, alpn) = match rest.split_once('@') {
                    Some((addr, alpn)) => (addr, Some(alpn.trim().to_owned())),
                    None => (rest, None),
                };
                let addr = iroh_tunnel::validate_endpoint_addr(
                    endpoint_addr,
                    &iroh_tunnel::relay_policy()?,
                )?;
                let route = Route::Iroh {
                    node_id: addr.id.to_string(),
                    endpoint_addr: endpoint_addr.trim().to_owned(),
                    alpn,
                };
                let mut host = host(&route)?;
                host.launch_only = true;
                Ok::<_, String>((name, host))
            })();
            match parsed {
                Ok((name, host)) => {
                    eprintln!(
                        "{LOG} {name}: route to gateway {} from {ENV} (this run only)",
                        host.route.node_id()
                    );
                    self.hosts.lock().unwrap().insert(name, Arc::new(host));
                }
                Err(error) => eprintln!("{LOG} ignoring {ENV} entry: {error}"),
            }
        }
    }

    fn write(&self) -> Result<(), String> {
        let Some(file) = self.file.lock().unwrap().clone() else {
            return Ok(());
        };
        let stored = Stored {
            routes: self
                .hosts
                .lock()
                .unwrap()
                .iter()
                .filter(|(_, host)| !host.launch_only)
                .map(|(name, host)| (name.clone(), host.route.clone()))
                .collect(),
        };
        let bytes = serde_json::to_vec_pretty(&stored).map_err(|e| e.to_string())?;
        if let Some(directory) = file.parent() {
            let _ = std::fs::create_dir_all(directory);
        }
        let partial = file.with_extension("json.partial");
        std::fs::write(&partial, bytes)
            .and_then(|()| std::fs::rename(&partial, &file))
            .map_err(|_| "Could not save the relay route.".into())
    }

    fn get(&self, origin: &str) -> Result<Option<Route>, String> {
        let name = origin_host(origin)?;
        Ok(self
            .hosts
            .lock()
            .unwrap()
            .get(&name)
            .map(|host| host.route.clone()))
    }

    /// Sets or, with no address, removes the route for a community origin.
    fn set(
        &self,
        origin: &str,
        endpoint_addr: Option<&str>,
        alpn: Option<&str>,
    ) -> Result<Option<Route>, String> {
        let name = origin_host(origin)?;
        let route = match endpoint_addr {
            Some(raw) => {
                let addr = iroh_tunnel::validate_endpoint_addr(raw, &iroh_tunnel::relay_policy()?)?;
                let route = Route::Iroh {
                    node_id: addr.id.to_string(),
                    endpoint_addr: raw.trim().to_owned(),
                    alpn: alpn.map(str::to_owned),
                };
                let host = host(&route)?;
                let mut hosts = self.hosts.lock().unwrap();
                if !hosts.contains_key(&name) && hosts.len() >= MAX_ROUTES {
                    return Err("Too many relay routes.".into());
                }
                // Replacing a host drops its tunnel once in-flight users finish.
                hosts.insert(name, Arc::new(host));
                Some(route)
            }
            None => {
                self.hosts.lock().unwrap().remove(&name);
                None
            }
        };
        self.write()?;
        Ok(route)
    }

    async fn endpoint(&self) -> Result<iroh::Endpoint, String> {
        self.endpoint
            .get_or_try_init(|| async {
                let mode = match &self.relay_mode {
                    Some(mode) => mode.clone(),
                    None => iroh_tunnel::relay_policy()?.relay_mode(),
                };
                let endpoint = iroh_tunnel::bind_endpoint(mode).await?;
                // A new id each launch: a gateway allowlist can't pin it yet.
                eprintln!("{LOG} this app's iroh node id: {}", endpoint.id());
                Ok::<_, String>(endpoint)
            })
            .await
            .cloned()
    }

    /// The loopback address that carries `name:port` over iroh, or `None` to
    /// connect as usual: no route, another port, or the gateway unreachable.
    async fn tunnel(&self, name: &str, port: u16) -> Option<SocketAddr> {
        if port != self.port {
            return None;
        }
        let host = self.hosts.lock().unwrap().get(&normalize(name))?.clone();
        let mut state = host.state.lock().await;
        if let Some(wait) = state
            .retry_at
            .and_then(|at| at.checked_duration_since(Instant::now()))
        {
            eprintln!(
                "{LOG} {name}: connection via DNS (iroh retried in {}s)",
                wait.as_secs() + 1
            );
            return None;
        }
        let dialed = async {
            if state.tunnel.is_none() {
                let endpoint = self.endpoint().await?;
                state.tunnel =
                    Some(RawTunnel::start(endpoint, host.addr.clone(), host.alpn).await?);
            }
            let tunnel = state.tunnel.as_ref().expect("started above");
            tunnel.connect(self.dial_timeout).await?;
            Ok::<_, String>((tunnel.local_addr(), tunnel.path()))
        }
        .await;
        match dialed {
            Ok((local, path)) => {
                eprintln!(
                    "{LOG} {name}: connection via iroh (gateway {}, {path})",
                    host.route.node_id()
                );
                state.retry_at = None;
                Some(local)
            }
            Err(error) => {
                eprintln!(
                    "{LOG} {name}: connection via DNS (iroh failed: {error}; retried in {}s)",
                    RETRY_AFTER.as_secs()
                );
                state.retry_at = Some(Instant::now() + RETRY_AFTER);
                None
            }
        }
    }

    async fn resolve(&self, name: &str) -> std::io::Result<Vec<SocketAddr>> {
        if let Some(local) = self.tunnel(name, self.port).await {
            return Ok(vec![local]);
        }
        // Port 0: the connector fills in the URL's port, as for the default resolver.
        Ok(tokio::net::lookup_host((name, 0)).await?.collect())
    }

    async fn websocket(
        &self,
        request: tungstenite::handshake::client::Request,
        config: Option<WebSocketConfig>,
        disable_nagle: bool,
        connector: Option<Connector>,
    ) -> Result<(WebSocketStream<MaybeTlsStream<TcpStream>>, Response), tungstenite::Error> {
        let uri = request.uri();
        let port = uri.port_u16().or(match uri.scheme_str() {
            Some("wss") => Some(443),
            Some("ws") => Some(80),
            _ => None,
        });
        let local = match (uri.host(), port) {
            (Some(name), Some(port)) => self.tunnel(name, port).await,
            _ => None,
        };
        let Some(local) = local else {
            return tokio_tungstenite::connect_async_tls_with_config(
                request,
                config,
                disable_nagle,
                connector,
            )
            .await;
        };
        // The request keeps its URL: Host, SNI and the certificate check stay
        // on the relay's name.
        let socket = TcpStream::connect(local).await?;
        if disable_nagle {
            socket.set_nodelay(true)?;
        }
        tokio_tungstenite::client_async_tls_with_config(request, socket, config, connector).await
    }
}

fn host(route: &Route) -> Result<Host, String> {
    let Route::Iroh {
        node_id,
        endpoint_addr,
        alpn,
    } = route;
    let addr = iroh_tunnel::validate_endpoint_addr(endpoint_addr, &iroh_tunnel::relay_policy()?)?;
    if addr.id.to_string() != *node_id {
        return Err("The route's node id does not match its address.".into());
    }
    let alpn = match alpn.as_deref() {
        None => iroh_tunnel::GATEWAY_ALPN,
        Some(alpn) if alpn.as_bytes() == iroh_tunnel::GATEWAY_ALPN => iroh_tunnel::GATEWAY_ALPN,
        Some(alpn) if alpn.as_bytes() == iroh_tunnel::ALPN => iroh_tunnel::ALPN,
        Some(_) => return Err("Unsupported relay route ALPN.".into()),
    };
    Ok(Host {
        route: route.clone(),
        addr,
        alpn,
        launch_only: false,
        state: tokio::sync::Mutex::default(),
    })
}

impl Route {
    fn node_id(&self) -> &str {
        let Route::Iroh { node_id, .. } = self;
        node_id
    }
}

fn normalize(name: &str) -> String {
    name.trim_end_matches('.').to_ascii_lowercase()
}

/// The relay host a route is for: a community origin on the default port.
fn origin_host(origin: &str) -> Result<String, String> {
    let url = url::Url::parse(origin.trim()).map_err(|_| "Invalid community URL.")?;
    let valid = matches!(url.scheme(), "https" | "wss")
        && url.port_or_known_default() == Some(ROUTED_PORT)
        && url.username().is_empty()
        && url.password().is_none()
        && url.query().is_none()
        && url.fragment().is_none()
        && matches!(url.path(), "" | "/");
    match url.host() {
        Some(url::Host::Domain(name)) if valid => Ok(normalize(name)),
        _ => Err("A relay route needs an https:// or wss:// community name on port 443.".into()),
    }
}

struct Resolver(&'static Routes);

impl reqwest::dns::Resolve for Resolver {
    fn resolve(&self, name: reqwest::dns::Name) -> reqwest::dns::Resolving {
        let routes = self.0;
        Box::pin(async move {
            let addrs = routes.resolve(name.as_str()).await?;
            Ok(Box::new(addrs.into_iter()) as reqwest::dns::Addrs)
        })
    }
}

/// Reads the saved routes from the app data directory, once at startup.
pub(crate) fn load(app_data: &Path) {
    let routes = Routes::global();
    routes.read(app_data.join(FILE));
    if let Ok(raw) = std::env::var(ENV) {
        routes.launch_routes(&raw);
    }
}

/// The relay client factory for HTTP: `builder` with relay hosts resolved
/// through their iroh route when they have one, and through DNS otherwise.
pub(crate) fn http(builder: reqwest::ClientBuilder) -> reqwest::ClientBuilder {
    builder.dns_resolver(Resolver(Routes::global()))
}

/// The relay client factory for WebSockets: `connect_async_tls_with_config`,
/// with the TCP connection made over the host's iroh route when it has one.
pub(crate) async fn websocket<R: IntoClientRequest + Unpin>(
    request: R,
    config: Option<WebSocketConfig>,
    disable_nagle: bool,
    connector: Option<Connector>,
) -> Result<(WebSocketStream<MaybeTlsStream<TcpStream>>, Response), tungstenite::Error> {
    Routes::global()
        .websocket(
            request.into_client_request()?,
            config,
            disable_nagle,
            connector,
        )
        .await
}

/// The loopback address carrying `name:port` over iroh, for a client that
/// pins its own resolution; `None` to resolve as usual.
pub(crate) async fn tunnel(name: &str, port: u16) -> Option<SocketAddr> {
    Routes::global().tunnel(name, port).await
}

/// The community's iroh route, if it has one.
#[tauri::command]
pub(crate) fn relay_iroh_route(community: String) -> Result<Option<Route>, String> {
    Routes::global().get(&community)
}

/// Sets the community's iroh route (a gateway's base64url `EndpointAddr`), or
/// removes it when `endpoint_addr` is absent.
#[tauri::command]
pub(crate) fn relay_iroh_route_set(
    community: String,
    endpoint_addr: Option<String>,
    alpn: Option<String>,
) -> Result<Option<Route>, String> {
    Routes::global().set(&community, endpoint_addr.as_deref(), alpn.as_deref())
}

#[cfg(test)]
#[path = "relay_route_tests.rs"]
mod tests;
