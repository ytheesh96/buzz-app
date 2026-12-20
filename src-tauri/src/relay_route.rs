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
//! When the gateway can't be reached within [`DIAL_TIMEOUT`] (waiting behind
//! another dial included), or a connection through it ends before the relay
//! answers (the gateway is up but can't reach the relay), the host resolves
//! through DNS as before and is retried over iroh after [`RETRY_AFTER`]. A
//! connection that fails that way is not retried; the next one falls back. A
//! host without a route never touches iroh.
//!
//! With `HTTPS_PROXY` (or `ALL_PROXY`) set, reqwest connects to the proxy and
//! never resolves the relay host itself, so routes are bypassed for HTTP.
//!
//! For the status UI, a routed host counts its open live sockets by the way
//! each connected and, separately, remembers which way its other connections
//! (HTTP, relay admin, pairing) went. Realtime traffic rides the live
//! sockets, so theirs is the path reported: iroh only while every open one is
//! on iroh, DNS as soon as one is not. The others count only while no live
//! socket is open. A live socket counts from the moment it connects until its
//! [`LiveSocket`] handle drops, so one that closes, or a connect that is
//! cancelled or times out, leaves nothing behind.
//!
//! Every connection to a routed host logs which way it went, on stderr with a
//! `[relay-route]` prefix: `via iroh` (and the iroh path) or `via DNS` (and
//! why). Hosts without a route log nothing.
//!
//! Without a UI, a route can be set at launch with `BUZZ_RELAY_IROH_ROUTES`
//! (see [`ENV`]); it isn't saved and wins over the saved route. From the page,
//! `relay_iroh_route_set` only routes a community saved in Buzz, so a script
//! can't send another site's traffic through a gateway of its choosing.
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
/// This install's iroh key (32 raw bytes, 0600) in the app data directory:
/// one node id per install, so a gateway's owner approves the device once.
const KEY_FILE: &str = "iroh-device.key";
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
    /// Whether this device's hello reached the gateway (only for
    /// `GATEWAY_ALPN` routes); see [`Routes::send_hello`].
    hello: Arc<Mutex<HelloState>>,
}

/// The hello to one gateway: resent until one is delivered, and again after
/// a back-off (the gateway may have refused or forgotten this device).
#[derive(Default)]
struct HelloState {
    delivered: bool,
    sending: bool,
    /// Not before this: after a failure (growing), or after a delivery.
    next_at: Option<Instant>,
    failures: u32,
}

/// After a delivered hello, the earliest one is sent again (after a
/// back-off), so a refused device doesn't send one per retry.
const HELLO_RESEND_AFTER: Duration = Duration::from_secs(10 * 60);
/// The longest wait between failed hellos (an older gateway refuses every
/// one); the wait starts at [`RETRY_AFTER`] and doubles. Short enough that a
/// device named during a long outage is named soon after it ends.
const HELLO_MAX_RETRY: Duration = Duration::from_secs(5 * 60);

fn hello_retry_after(failures: u32) -> Duration {
    RETRY_AFTER
        .saturating_mul(1 << failures.saturating_sub(1).min(16))
        .min(HELLO_MAX_RETRY)
}

#[derive(Default)]
struct State {
    tunnel: Option<Arc<RawTunnel>>,
    retry_at: Option<Instant>,
    /// Which way the last other connection (HTTP, relay admin, pairing) went;
    /// the status UI's signal while no live socket is open.
    request: Option<LinkPath>,
}

/// A host's open live sockets, by the way each connected.
#[derive(Default, Clone, Copy, Debug, PartialEq, Eq)]
struct Live {
    iroh: usize,
    dns: usize,
}

impl Live {
    /// The way realtime goes: DNS if any open socket is on DNS, iroh if all
    /// are on iroh, `None` without one.
    fn path(self) -> Option<LinkPath> {
        if self.dns > 0 {
            Some(LinkPath::Dns)
        } else if self.iroh > 0 {
            Some(LinkPath::Iroh)
        } else {
            None
        }
    }

    fn count(&mut self, path: LinkPath) -> &mut usize {
        match path {
            LinkPath::Iroh => &mut self.iroh,
            LinkPath::Dns => &mut self.dns,
        }
    }
}

/// Open live sockets by relay host name. Kept apart from [`Host`] so a
/// socket opened before its route was replaced still counts, and so a
/// [`LiveSocket`] can drop it without awaiting the host's state.
type LiveSockets = Arc<Mutex<HashMap<String, Live>>>;

/// Counts one live socket toward its host's path until dropped; hold it as
/// long as the socket. Counts nothing for a host without a route, or a socket
/// on a port the route doesn't cover.
#[must_use = "the live socket stops counting when this drops"]
pub(crate) struct LiveSocket(Option<(LiveSockets, String, LinkPath)>);

impl Drop for LiveSocket {
    fn drop(&mut self) {
        let Some((live, name, path)) = self.0.take() else {
            return;
        };
        let mut live = live
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        if let Some(sockets) = live.get_mut(&name) {
            let count = sockets.count(path);
            *count = count.saturating_sub(1);
            if *sockets == Live::default() {
                live.remove(&name);
            }
        }
    }
}

impl State {
    fn backing_off(&self) -> bool {
        self.retry_at.is_some_and(|at| at > Instant::now())
    }

    /// The way to report: the open live sockets', else the other
    /// connections'. A stream through the tunnel that failed since counts at
    /// once, rather than when the next connection notices it.
    fn link(&self, live: Live) -> Option<LinkPath> {
        live.path().or(match self.request {
            Some(LinkPath::Iroh) if self.tunnel.as_ref().is_some_and(|t| t.failed()) => {
                Some(LinkPath::Dns)
            }
            other => other,
        })
    }
}

/// What a connection to a relay host is for, which decides where its path is
/// recorded.
#[derive(Clone, Copy, PartialEq, Eq)]
enum Use {
    /// A community's live socket (realtime), recorded once it connects.
    Live,
    /// Anything else: HTTP, relay admin, pairing.
    Request,
}

/// Which way a connection to a routed host went.
#[derive(Serialize, Clone, Copy, Debug, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub(crate) enum LinkPath {
    /// Through the private iroh route.
    Iroh,
    /// Through public DNS, as for a host without a route.
    Dns,
}

/// What [`relay_connection_path`] reports for a community.
#[derive(Serialize, Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) struct ConnectionPath {
    /// Whether the relay host has a route (saved or from [`ENV`]).
    routed: bool,
    /// The way it connects now: its open live sockets', else its last other
    /// connection's. `None` before one, or without a route.
    last: Option<LinkPath>,
    /// The gateway refused this device: its owner hasn't approved it yet.
    #[serde(rename = "waitingApproval")]
    waiting_approval: bool,
}

/// Relay hosts with an iroh route, and their tunnels.
pub(crate) struct Routes {
    file: Mutex<Option<PathBuf>>,
    /// Where this install's iroh key lives; `None` (tests, or before [`load`])
    /// gives a new node id each launch.
    key_file: Mutex<Option<PathBuf>>,
    /// The key once loaded (or, after a failed load, the one the endpoint
    /// was bound with). Not cached while it can't be loaded, so the next use
    /// retries.
    key: Mutex<Option<iroh::SecretKey>>,
    /// This app's version for the hello to each gateway ([`device_hello`]);
    /// `None` (tests, or before [`load`]) sends none.
    app_version: Mutex<Option<String>>,
    hosts: Mutex<HashMap<String, Arc<Host>>>,
    live: LiveSockets,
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
            key_file: Mutex::default(),
            key: Mutex::default(),
            app_version: Mutex::default(),
            hosts: Mutex::default(),
            live: LiveSockets::default(),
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

    /// Whether the community origin's host has a route, and which way it
    /// connects now. An address a route can't cover (another port, an IP,
    /// a path, not a URL) has none.
    async fn path(&self, origin: &str) -> ConnectionPath {
        let Ok(name) = origin_host(origin) else {
            return ConnectionPath {
                routed: false,
                last: None,
                waiting_approval: false,
            };
        };
        let host = self.hosts.lock().unwrap().get(&name).cloned();
        match host {
            Some(host) => {
                let live = self.live.lock().unwrap().get(&name).copied();
                let state = host.state.lock().await;
                ConnectionPath {
                    routed: true,
                    last: state.link(live.unwrap_or_default()),
                    waiting_approval: state.tunnel.as_ref().is_some_and(|t| t.refused()),
                }
            }
            None => ConnectionPath {
                routed: false,
                last: None,
                waiting_approval: false,
            },
        }
    }

    /// Whether the relay at `relay` (a `wss://` or `https://` URL) has a
    /// route, whatever its port or the route's current state. The renderer
    /// can't dial iroh, so such a relay's live socket is always native.
    fn routed(&self, relay: &str) -> bool {
        let Ok(url) = url::Url::parse(relay.trim()) else {
            return false;
        };
        match url.host() {
            Some(url::Host::Domain(name)) => {
                self.hosts.lock().unwrap().contains_key(&normalize(name))
            }
            _ => false,
        }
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
                // A key that can't be loaded gets a new one for this launch,
                // remembered so the app reports the id the endpoint uses.
                let key = match self.device_key() {
                    Some(key) => key,
                    None => {
                        let mut bytes = [0u8; 32];
                        getrandom::fill(&mut bytes)
                            .map_err(|e| format!("Could not create a key: {e}"))?;
                        let key = iroh::SecretKey::from_bytes(&bytes);
                        self.key.lock().unwrap().get_or_insert(key).clone()
                    }
                };
                let endpoint = iroh_tunnel::bind_endpoint_with_key(mode, Some(key)).await?;
                eprintln!("{LOG} this app's iroh node id: {}", endpoint.id());
                Ok::<_, String>(endpoint)
            })
            .await
            .cloned()
    }

    /// Pairs this install with the gateway at `endpoint_addr` and waits for its
    /// owner to confirm the code; `on_code` gets the 6 digits to show once the
    /// gateway holds the claim. The request carries this device's hello (type
    /// and system, never its name).
    async fn pair(
        &self,
        endpoint_addr: &str,
        secret: &str,
        on_code: impl Fn(String),
        person: Option<iroh_tunnel::PersonSigner<'_>>,
    ) -> Result<(), String> {
        let addr =
            iroh_tunnel::validate_endpoint_addr(endpoint_addr, &iroh_tunnel::relay_policy()?)?;
        let secret = iroh_tunnel::pair_secret(secret)?;
        let endpoint = self.endpoint().await?;
        let version = self.app_version.lock().unwrap().clone().unwrap_or_default();
        let hello = device_hello(device_kind(), os_label(), &version);
        let result =
            iroh_tunnel::pair_with_gateway(&endpoint, addr, &secret, &hello, on_code, person).await;
        if let Err(error) = &result {
            eprintln!(
                "{LOG} pairing with the gateway ended: {}",
                iroh_tunnel::log_line(error)
            );
        }
        result
    }

    /// This install's iroh key, loaded (or created) from `key_file` and then
    /// kept. `None` before the path is set or while loading fails; the next
    /// use tries again (until the endpoint is bound, which then fixes the id
    /// for this launch, one a gateway with an allowlist won't know).
    fn device_key(&self) -> Option<iroh::SecretKey> {
        let mut key = self.key.lock().unwrap();
        if key.is_none() {
            let file = self.key_file.lock().unwrap().clone()?;
            match iroh_tunnel::load_or_create_device_key(&file) {
                Ok(loaded) => *key = Some(loaded),
                Err(error) => eprintln!("{LOG} {error}; will try again on next use"),
            }
        }
        key.clone()
    }

    /// The loopback address that carries `name:port` over iroh, or `None` to
    /// connect as usual: no route, another port, or the gateway unreachable.
    /// The host's state is only held to pick the tunnel, never across a dial,
    /// so other requests to the host don't queue behind one.
    async fn tunnel(&self, name: &str, port: u16, kind: Use) -> Option<SocketAddr> {
        if port != self.port {
            return None;
        }
        let host = self.hosts.lock().unwrap().get(&normalize(name))?.clone();
        let tunnel = {
            let mut state = host.state.lock().await;
            if let Some(wait) = state
                .retry_at
                .and_then(|at| at.checked_duration_since(Instant::now()))
            {
                eprintln!(
                    "{LOG} {name}: connection via DNS (iroh retried in {}s)",
                    wait.as_secs() + 1
                );
                // A live socket is recorded once it connects.
                if kind == Use::Request {
                    state.request = Some(LinkPath::Dns);
                }
                return None;
            }
            if state.tunnel.is_none() {
                let started = async {
                    let endpoint = self.endpoint().await?;
                    RawTunnel::start(endpoint, host.addr.clone(), host.alpn, self.dial_timeout)
                        .await
                }
                .await;
                match started {
                    Ok(tunnel) => state.tunnel = Some(Arc::new(tunnel)),
                    Err(error) => {
                        drop(state);
                        self.back_off(&host, name, &error).await;
                        return None;
                    }
                }
            }
            state.tunnel.clone().expect("started above")
        };
        self.send_hello(&host, &tunnel);
        let checked = match tunnel.take_failure() {
            Some(failure) => Err(failure),
            None => tunnel.connect().await,
        };
        match checked {
            Ok(()) => {
                eprintln!(
                    "{LOG} {name}: connection via iroh (gateway {}, {})",
                    host.route.node_id(),
                    tunnel.path()
                );
                if kind == Use::Request {
                    let mut state = host.state.lock().await;
                    // A back-off that landed while connecting wins: the
                    // tunnel failed meanwhile, and the next connection falls
                    // back.
                    if !state.backing_off() {
                        state.request = Some(LinkPath::Iroh);
                    }
                }
                Some(tunnel.local_addr())
            }
            Err(error) => {
                self.back_off(&host, name, &error).await;
                None
            }
        }
    }

    /// Tells `host`'s gateway what this device is, so its owner sees more
    /// than a code, in the background: unless one was delivered since the
    /// last back-off, one is in flight, or the last failure's wait isn't
    /// over. Not with a test route (`ALPN`), nor before [`load`].
    fn send_hello(&self, host: &Arc<Host>, tunnel: &RawTunnel) {
        if host.alpn != iroh_tunnel::GATEWAY_ALPN {
            return;
        }
        let Some(version) = self.app_version.lock().unwrap().clone() else {
            return;
        };
        {
            let mut hello = host.hello.lock().unwrap();
            if hello.delivered
                || hello.sending
                || hello.next_at.is_some_and(|at| Instant::now() < at)
            {
                return;
            }
            hello.sending = true;
        }
        let send = tunnel.hello(device_hello(device_kind(), os_label(), &version));
        let state = host.hello.clone();
        let gateway = host.route.node_id().to_owned();
        tokio::spawn(async move {
            let result = send.await;
            let mut hello = state.lock().unwrap();
            hello.sending = false;
            match result {
                Ok(()) => {
                    hello.delivered = true;
                    hello.failures = 0;
                    hello.next_at = Some(Instant::now() + HELLO_RESEND_AFTER);
                }
                Err(error) => {
                    hello.failures = hello.failures.saturating_add(1);
                    let wait = hello_retry_after(hello.failures);
                    hello.next_at = Some(Instant::now() + wait);
                    eprintln!(
                        "{LOG} gateway {gateway}: device hello not sent ({error}); retried in {}s",
                        wait.as_secs()
                    );
                }
            }
        });
    }

    /// Sends `host` through DNS for [`RETRY_AFTER`].
    async fn back_off(&self, host: &Host, name: &str, error: &str) {
        // The gateway may have refused (or forgotten) this device: say what
        // it is again on a later try (not sooner than HELLO_RESEND_AFTER after
        // the last delivered one).
        host.hello.lock().unwrap().delivered = false;
        let mut state = host.state.lock().await;
        eprintln!(
            "{LOG} {name}: connection via DNS (iroh failed: {error}; retried in {}s)",
            RETRY_AFTER.as_secs()
        );
        state.retry_at = Some(Instant::now() + RETRY_AFTER);
        state.request = Some(LinkPath::Dns);
        // Already acted on: the retry starts clean.
        if let Some(tunnel) = &state.tunnel {
            tunnel.take_failure();
        }
    }

    /// Marks `name` failed after a connection through its tunnel failed before
    /// the relay answered.
    async fn failed(&self, name: &str, error: &str) {
        let host = self.hosts.lock().unwrap().get(&normalize(name)).cloned();
        if let Some(host) = host {
            self.back_off(&host, name, error).await;
        }
    }

    /// Counts a live socket to `name:port` that connected by `path` until the
    /// returned handle drops. Only a routed host on the routed port counts:
    /// a socket on another port isn't the community's, whatever its name.
    fn live_socket(&self, name: &str, port: Option<u16>, path: LinkPath) -> LiveSocket {
        let name = normalize(name);
        if port != Some(self.port) || !self.hosts.lock().unwrap().contains_key(&name) {
            return LiveSocket(None);
        }
        *self
            .live
            .lock()
            .unwrap()
            .entry(name.clone())
            .or_default()
            .count(path) += 1;
        LiveSocket(Some((self.live.clone(), name, path)))
    }

    async fn resolve(&self, name: &str) -> std::io::Result<Vec<SocketAddr>> {
        if let Some(local) = self.tunnel(name, self.port, Use::Request).await {
            return Ok(vec![local]);
        }
        // Port 0: the connector fills in the URL's port, as for the default resolver.
        Ok(tokio::net::lookup_host((name, 0)).await?.collect())
    }

    /// A WebSocket that isn't a live socket: nothing counts it.
    async fn websocket(
        &self,
        request: tungstenite::handshake::client::Request,
        config: Option<WebSocketConfig>,
        disable_nagle: bool,
        connector: Option<Connector>,
    ) -> Result<(WebSocketStream<MaybeTlsStream<TcpStream>>, Response), tungstenite::Error> {
        let (socket, response, _) = self
            .connect(request, config, disable_nagle, connector, Use::Request)
            .await?;
        Ok((socket, response))
    }

    /// A community's live socket, counted toward its host's path until the
    /// returned [`LiveSocket`] drops. It is counted in the same poll that
    /// connects it, so a connect dropped before then (cancelled, timed out)
    /// counts nothing.
    async fn live_websocket(
        &self,
        request: tungstenite::handshake::client::Request,
        config: Option<WebSocketConfig>,
        disable_nagle: bool,
        connector: Option<Connector>,
    ) -> Result<
        (
            WebSocketStream<MaybeTlsStream<TcpStream>>,
            Response,
            LiveSocket,
        ),
        tungstenite::Error,
    > {
        let (name, port) = name_and_port(request.uri());
        let (socket, response, path) = self
            .connect(request, config, disable_nagle, connector, Use::Live)
            .await?;
        let live = self.live_socket(&name, port, path);
        Ok((socket, response, live))
    }

    /// Connects `request`, over the host's tunnel when it has one, and says
    /// which way it went.
    async fn connect(
        &self,
        request: tungstenite::handshake::client::Request,
        config: Option<WebSocketConfig>,
        disable_nagle: bool,
        connector: Option<Connector>,
        kind: Use,
    ) -> Result<
        (
            WebSocketStream<MaybeTlsStream<TcpStream>>,
            Response,
            LinkPath,
        ),
        tungstenite::Error,
    > {
        let (name, port) = name_and_port(request.uri());
        let local = match port {
            Some(port) if !name.is_empty() => self.tunnel(&name, port, kind).await,
            _ => None,
        };
        let Some(local) = local else {
            let (socket, response) = tokio_tungstenite::connect_async_tls_with_config(
                request,
                config,
                disable_nagle,
                connector,
            )
            .await?;
            return Ok((socket, response, LinkPath::Dns));
        };
        // The request keeps its URL: Host, SNI and the certificate check stay
        // on the relay's name.
        let connected = async {
            let socket = TcpStream::connect(local).await?;
            if disable_nagle {
                socket.set_nodelay(true)?;
            }
            tokio_tungstenite::client_async_tls_with_config(request, socket, config, connector)
                .await
        }
        .await;
        if let Err(error) = &connected {
            // An HTTP answer came from the relay; anything else (TLS, an early
            // EOF, a broken handshake) means the route didn't reach it.
            if !matches!(error, tungstenite::Error::Http(_)) {
                self.failed(&name, &error.to_string()).await;
            }
        }
        let (socket, response) = connected?;
        Ok((socket, response, LinkPath::Iroh))
    }
}

/// The host and port a WebSocket request connects to.
fn name_and_port(uri: &tungstenite::http::Uri) -> (String, Option<u16>) {
    let port = uri.port_u16().or(match uri.scheme_str() {
        Some("wss") => Some(443),
        Some("ws") => Some(80),
        _ => None,
    });
    (uri.host().unwrap_or_default().to_owned(), port)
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
        hello: Arc::default(),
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

/// Fails unless `origin` names one of `communities` (community URLs, as the
/// page reports them), so a route can't be set for any other host.
fn saved_community(origin: &str, communities: &[String]) -> Result<(), String> {
    let name = origin_host(origin)?;
    if communities
        .iter()
        .any(|community| origin_host(community).is_ok_and(|saved| saved == name))
    {
        Ok(())
    } else {
        Err("A relay route needs a community saved in Buzz.".into())
    }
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

/// Longest OS name put in a hello, in characters.
const MAX_OS_LABEL: usize = 32;

/// The hello this device sends a gateway: `{"description": "<kind> — <OS>",
/// "app": "<version>"}`, e.g. "Mac (Apple silicon) — macOS", so the
/// gateway's owner can tell waiting devices apart (with their codes). Never
/// the computer's or user's name: it often names a person, and the hello
/// goes to every gateway, including other people's communities.
pub(crate) fn device_hello(kind: &str, os: &str, app_version: &str) -> Vec<u8> {
    let os = one_line(os, MAX_OS_LABEL);
    let description = if os.is_empty() {
        kind.to_owned()
    } else {
        format!("{kind} — {os}")
    };
    serde_json::to_vec(&serde_json::json!({ "description": description, "app": app_version }))
        .unwrap_or_default()
}

/// `text` on one line: controls become spaces, whitespace collapses, cut to
/// `max` characters.
fn one_line(text: &str, max: usize) -> String {
    text.chars()
        .map(|c| if c.is_control() { ' ' } else { c })
        .collect::<String>()
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ")
        .chars()
        .take(max)
        .collect::<String>()
        .trim()
        .to_owned()
}

/// What kind of computer this is, from the build target alone.
fn device_kind() -> &'static str {
    match (std::env::consts::OS, std::env::consts::ARCH) {
        ("macos", "aarch64") => "Mac (Apple silicon)",
        ("macos", _) => "Mac (Intel)",
        ("windows", _) => "Windows PC",
        ("linux", _) => "Linux PC",
        _ => "Computer",
    }
}

/// The OS, by name: on Linux the distribution ("Arch Linux"), read once.
fn os_label() -> &'static str {
    static LABEL: OnceLock<String> = OnceLock::new();
    LABEL.get_or_init(|| match std::env::consts::OS {
        "macos" => "macOS".into(),
        "windows" => "Windows".into(),
        "linux" => std::fs::read_to_string("/etc/os-release")
            .ok()
            .and_then(|text| os_release_name(&text))
            .unwrap_or_else(|| "Linux".into()),
        other => other.into(),
    })
}

/// `NAME` from an os-release file ("Arch Linux", "Ubuntu").
pub(crate) fn os_release_name(text: &str) -> Option<String> {
    let value = text.lines().find_map(|line| line.strip_prefix("NAME="))?;
    let name = one_line(
        value.trim().trim_matches(|c| c == '"' || c == '\''),
        MAX_OS_LABEL,
    );
    (!name.is_empty()).then_some(name)
}

/// Reads the saved routes from the app data directory, once at startup.
pub(crate) fn load(app_data: &Path, app_version: &str) {
    let routes = Routes::global();
    *routes.key_file.lock().unwrap() = Some(app_data.join(KEY_FILE));
    *routes.app_version.lock().unwrap() = Some(app_version.to_owned());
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
/// For a community's live socket, use [`live_websocket`].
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

/// [`websocket`] for a community's live socket: the status UI reports the
/// way the open live sockets connected over the way other connections went.
/// Keep the [`LiveSocket`] for as long as the socket; dropping it stops the
/// socket counting.
pub(crate) async fn live_websocket<R: IntoClientRequest + Unpin>(
    request: R,
    config: Option<WebSocketConfig>,
    disable_nagle: bool,
    connector: Option<Connector>,
) -> Result<
    (
        WebSocketStream<MaybeTlsStream<TcpStream>>,
        Response,
        LiveSocket,
    ),
    tungstenite::Error,
> {
    Routes::global()
        .live_websocket(
            request.into_client_request()?,
            config,
            disable_nagle,
            connector,
        )
        .await
}

/// Whether `relay` (a community URL) has an iroh route, saved or from
/// [`ENV`]. Its live socket must be native: the renderer can't dial iroh.
pub(crate) fn routed(relay: &str) -> bool {
    #[cfg(test)]
    if tests::ROUTED_FOR_TEST.with(|routed| routed.borrow().iter().any(|r| r == relay)) {
        return true;
    }
    Routes::global().routed(relay)
}

/// Makes [`routed`] answer yes for `relay` on this thread, for tests whose
/// loopback relay can't carry a real route.
#[cfg(test)]
pub(crate) fn route_for_test(relay: &str) {
    tests::ROUTED_FOR_TEST.with(|routed| routed.borrow_mut().push(relay.to_owned()));
}

/// The loopback address carrying `name:port` over iroh, for a client that
/// pins its own resolution; `None` to resolve as usual.
pub(crate) async fn tunnel(name: &str, port: u16) -> Option<SocketAddr> {
    Routes::global().tunnel(name, port, Use::Request).await
}

/// The community's iroh route, if it has one.
#[tauri::command]
pub(crate) fn relay_iroh_route(community: String) -> Result<Option<Route>, String> {
    Routes::global().get(&community)
}

/// Whether the community's relay has an iroh route and which way it connects
/// now (`iroh` or `dns`), so the UI shows the path in use rather than only
/// whether a route is saved. An address no route can cover reports
/// `routed: false`.
#[tauri::command]
pub(crate) async fn relay_connection_path(community: String) -> ConnectionPath {
    Routes::global().path(&community).await
}

/// This install's iroh node id, the one a gateway's owner approves (the app
/// shows its first 12 characters as the device code). `None` when the key
/// can't be loaded or created.
#[tauri::command]
pub(crate) fn relay_iroh_device_id() -> Option<String> {
    Routes::global()
        .device_key()
        .map(|key| key.public().to_string())
}

/// Pairs this device with a gateway (`endpoint_addr` and `secret` come from
/// the pairing link) and resolves once its owner confirmed the code (up to
/// the link's 10 minutes). `on_code` gets the 6 digits to show; the owner's
/// screen shows the same. Errors are a known reason (`expired`, `used`,
/// `cancelled`, `wrong`, `unknown`, `busy`), `refused` or `unreachable`.
#[tauri::command]
pub(crate) async fn relay_iroh_pair(
    endpoint_addr: String,
    secret: String,
    on_code: tauri::ipc::Channel<String>,
) -> Result<(), String> {
    Routes::global()
        .pair(
            &endpoint_addr,
            &secret,
            |code| {
                let _ = on_code.send(code);
            },
            None,
        )
        .await
}

/// Pairs this device with a gateway from an offer its owner sent this person
/// ("Send to a person", person_pairing.rs): no digits; the reveal is signed
/// with this identity's Nostr key, and buzz-host confirms on a valid
/// signature. Same errors as `relay_iroh_pair`.
///
/// For an invite offer (the link this person joined with) `membership` is the
/// relay-signed member list read after joining (JSON) and `name` the name
/// they go by: the reveal also names this identity as the signer, and
/// buzz-host confirms only if the list names it.
#[tauri::command]
pub(crate) async fn relay_iroh_pair_person(
    host: tauri::State<'_, crate::identity::IdentityHost>,
    endpoint_addr: String,
    secret: String,
    membership: Option<String>,
    name: Option<String>,
) -> Result<(), String> {
    let invite = membership
        .map(|m| crate::person_pairing::InviteProof::parse(&m, name))
        .transpose()?;
    let identity = host.inner().clone();
    let sign = move |challenge: [u8; 32]| {
        let identity = identity.clone();
        let invite = invite.clone();
        Box::pin(async move {
            identity
                .with_key(move |key, viewer| {
                    let sig = crate::person_pairing::sign_person_challenge(key, &challenge)?;
                    Ok(crate::person_pairing::reveal_fields(
                        sig,
                        viewer,
                        invite.as_ref(),
                    ))
                })
                .await
                .map_err(|e| e.to_string())
        })
            as std::pin::Pin<
                Box<
                    dyn std::future::Future<
                            Output = Result<serde_json::Map<String, serde_json::Value>, String>,
                        > + Send,
                >,
            >
    };
    Routes::global()
        .pair(&endpoint_addr, &secret, |_| {}, Some(&sign))
        .await
}

/// Sets the community's iroh route (a gateway's base64url `EndpointAddr`), or
/// removes it when `endpoint_addr` is absent. Only a community saved in Buzz
/// can get a route.
#[tauri::command]
pub(crate) fn relay_iroh_route_set(
    credentials: tauri::State<'_, crate::credential_service::CredentialService>,
    community: String,
    endpoint_addr: Option<String>,
    alpn: Option<String>,
) -> Result<Option<Route>, String> {
    if endpoint_addr.is_some() {
        saved_community(&community, &credentials.saved_communities())?;
    }
    Routes::global().set(&community, endpoint_addr.as_deref(), alpn.as_deref())
}

#[cfg(test)]
#[path = "relay_route_tests.rs"]
mod tests;
