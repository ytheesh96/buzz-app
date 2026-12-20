//! Loopback tunnel from the WebView to buzz-host machines over iroh.
//!
//! The WebView can only open `ws://`/`wss://` sockets, so this binds one
//! `127.0.0.1` listener and forwards each accepted socket's HTTP request,
//! with the `/t/<secret>/<machineId>` prefix stripped, onto a QUIC
//! bi-stream of a pooled iroh connection to that machine. The listener only
//! serves requests that carry the per-session secret and a Buzz WebView
//! `Origin`, and only dials endpoint addresses allowed by the local relay
//! policy (mirrors `buzz-mesh-compute`'s `transport_policy`).

use std::collections::HashMap;
use std::net::{IpAddr, Ipv4Addr, SocketAddr};
use std::path::Path;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine as _};
use iroh::endpoint::{presets, Connection, ConnectionError, VarInt};
use iroh::{Endpoint, EndpointAddr, RelayMap, RelayMode, RelayUrl, SecretKey, TransportAddr};
use tokio::io::{AsyncReadExt as _, AsyncWriteExt as _};
use tokio::net::{TcpListener, TcpStream};

/// ALPN buzz-host accepts tunnelled HTTP/WebSocket streams on.
pub const ALPN: &[u8] = b"buzz-host/ws/1";
/// ALPN of a buzz-host iroh gateway (`buzz-host-iroh gateway --alpn
/// buzz-gateway/tls/1`): raw bytes to the relay's TLS front door.
pub const GATEWAY_ALPN: &[u8] = b"buzz-gateway/tls/1";
/// ALPN of a gateway's device hello (buzz-host's `HELLO_ALPN`): one
/// unidirectional stream with `{"description": .., "app": ..}`, so the owner
/// sees what a waiting device is next to its code. Gateways that predate it
/// refuse the ALPN; that is ignored.
pub const HELLO_ALPN: &[u8] = b"buzz-gateway/hello/1";
/// How long a hello may take, dial included.
const HELLO_TIMEOUT: Duration = Duration::from_secs(10);

const RELAYS_ENV: &str = "BUZZ_MESH_IROH_RELAYS";
const MAX_ENDPOINT_ADDR_LEN: usize = 64 * 1024;
const MAX_TRANSPORT_ADDRS: usize = 16;
const MAX_MACHINE_ID_LEN: usize = 128;
const MAX_PATH_LEN: usize = 4096;
const MAX_HEAD_LEN: usize = 16 * 1024;
const HEAD_TIMEOUT: Duration = Duration::from_secs(5);
const DIAL_TIMEOUT: Duration = Duration::from_secs(15);
const ALLOWED_ORIGINS: &[&str] = &[
    "tauri://localhost",
    "http://tauri.localhost",
    "https://tauri.localhost",
    "http://localhost:1430",
    "http://127.0.0.1:1430",
];
/// mesh-llm's default public relays, accepted in `Default` mode alongside
/// iroh's production relays, as `transport_policy` does.
const MESH_LLM_DEFAULT_RELAYS: &[&str] = &[
    "https://usw1-2.relay.michaelneale.mesh-llm.iroh.link./",
    "https://aps1-1.relay.michaelneale.mesh-llm.iroh.link./",
    "https://euc1-1.relay.michaelneale.mesh-llm.iroh.link./",
    "https://use1-1.relay.michaelneale.mesh-llm.iroh.link./",
];

/// Locally configured relay policy (`BUZZ_MESH_IROH_RELAYS`).
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) enum RelayPolicy {
    Disabled,
    Default,
    Custom(Vec<RelayUrl>),
}

pub(crate) fn relay_policy() -> Result<RelayPolicy, String> {
    relay_policy_from(std::env::var(RELAYS_ENV).ok().as_deref())
}

fn relay_policy_from(raw: Option<&str>) -> Result<RelayPolicy, String> {
    match raw.map(str::trim) {
        Some("0") => Ok(RelayPolicy::Disabled),
        None | Some("") | Some("1") | Some("default") => Ok(RelayPolicy::Default),
        Some(list) => {
            let urls = list
                .split(',')
                .map(str::trim)
                .filter(|url| !url.is_empty())
                .map(parse_configured_relay)
                .collect::<Result<Vec<_>, _>>()?;
            if urls.is_empty() {
                return Err(format!("{RELAYS_ENV} must contain at least one relay URL"));
            }
            Ok(RelayPolicy::Custom(urls))
        }
    }
}

fn parse_configured_relay(raw: &str) -> Result<RelayUrl, String> {
    let parsed = url::Url::parse(raw).map_err(|e| format!("invalid relay URL {raw:?}: {e}"))?;
    let loopback = parsed.host().is_some_and(|host| match host {
        url::Host::Domain(domain) => domain.eq_ignore_ascii_case("localhost"),
        url::Host::Ipv4(ip) => ip.is_loopback(),
        url::Host::Ipv6(ip) => ip.is_loopback(),
    });
    if parsed.scheme() != "https" && !(parsed.scheme() == "http" && loopback) {
        return Err(format!(
            "relay URL {raw:?} must use https (http is allowed only for loopback development)"
        ));
    }
    if !parsed.username().is_empty()
        || parsed.password().is_some()
        || parsed.query().is_some()
        || parsed.fragment().is_some()
        || !matches!(parsed.path(), "" | "/")
    {
        return Err(format!(
            "relay URL {raw:?} must be an origin without credentials, path, query, or fragment"
        ));
    }
    raw.parse::<RelayUrl>()
        .map_err(|e| format!("invalid iroh relay URL {raw:?}: {e}"))
}

impl RelayPolicy {
    pub(crate) fn relay_mode(&self) -> RelayMode {
        match self {
            Self::Disabled => RelayMode::Disabled,
            Self::Default => RelayMode::Default,
            Self::Custom(urls) => RelayMode::Custom(urls.iter().cloned().collect::<RelayMap>()),
        }
    }

    fn allows(&self, relay: &RelayUrl) -> bool {
        match self {
            Self::Disabled => false,
            Self::Default => {
                iroh::defaults::prod::default_relay_map().contains(relay)
                    || MESH_LLM_DEFAULT_RELAYS
                        .iter()
                        .any(|known| known.parse::<RelayUrl>().is_ok_and(|k| &k == relay))
            }
            Self::Custom(urls) => urls.contains(relay),
        }
    }
}

/// Decodes an advertised `EndpointAddr` (URL_SAFE_NO_PAD base64 JSON) and
/// keeps only transports this node may dial. Fails when none remain.
pub(crate) fn validate_endpoint_addr(
    raw: &str,
    policy: &RelayPolicy,
) -> Result<EndpointAddr, String> {
    let raw = raw.trim();
    if raw.is_empty() || raw.len() > MAX_ENDPOINT_ADDR_LEN {
        return Err("Iroh endpoint address is empty or too long.".into());
    }
    let bytes = URL_SAFE_NO_PAD
        .decode(raw)
        .map_err(|e| format!("Invalid Iroh endpoint address encoding: {e}"))?;
    let mut addr: EndpointAddr = serde_json::from_slice(&bytes)
        .map_err(|e| format!("Invalid Iroh endpoint address: {e}"))?;
    if addr.addrs.is_empty() || addr.addrs.len() > MAX_TRANSPORT_ADDRS {
        return Err(format!(
            "Iroh endpoint must contain 1..={MAX_TRANSPORT_ADDRS} transport addresses."
        ));
    }
    let mut rejected = Vec::new();
    addr.addrs.retain(|transport| match transport {
        TransportAddr::Relay(relay) if policy.allows(relay) => true,
        TransportAddr::Ip(socket) if dialable_socket(*socket) => true,
        other => {
            rejected.push(format!("{other:?}"));
            false
        }
    });
    if addr.addrs.is_empty() {
        return Err(format!(
            "Iroh endpoint has no usable transport address (rejected: {}).",
            rejected.join(", ")
        ));
    }
    Ok(addr)
}

fn dialable_socket(socket: SocketAddr) -> bool {
    let ip = socket.ip();
    !(socket.port() == 0
        || ip.is_unspecified()
        || ip.is_loopback()
        || ip.is_multicast()
        || match ip {
            IpAddr::V4(ip) => ip.is_link_local() || ip.is_broadcast(),
            IpAddr::V6(ip) => ip.is_unicast_link_local(),
        })
}

fn validate_machine_id(id: &str) -> Result<(), String> {
    let valid = !id.is_empty()
        && id.len() <= MAX_MACHINE_ID_LEN
        && !id.contains("..")
        && id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.'));
    if valid {
        Ok(())
    } else {
        Err("Invalid machine id.".into())
    }
}

fn validate_path(path: &str) -> Result<(), String> {
    let valid = path.is_empty()
        || (path.starts_with('/')
            && path.len() <= MAX_PATH_LEN
            && path.bytes().all(|b| b.is_ascii_graphic() && b != b'#'));
    if valid {
        Ok(())
    } else {
        Err("Tunnel path must be empty or start with / and contain no spaces or control characters.".into())
    }
}

fn constant_time_eq(a: &[u8], b: &[u8]) -> bool {
    a.len() == b.len() && a.iter().zip(b).fold(0u8, |acc, (x, y)| acc | (x ^ y)) == 0
}

type ConnectionSlot = Arc<tokio::sync::Mutex<Option<Connection>>>;

struct Machine {
    addr: EndpointAddr,
    connection: ConnectionSlot,
}

struct Shared {
    endpoint: Endpoint,
    secret: String,
    machines: Mutex<HashMap<String, Machine>>,
}

/// A running loopback listener and its iroh endpoint.
struct Tunnel {
    shared: Arc<Shared>,
    port: u16,
    accept: tokio::task::JoinHandle<()>,
}

impl Drop for Tunnel {
    fn drop(&mut self) {
        self.accept.abort();
    }
}

/// A dial-only endpoint: no discovery, relays per the local policy.
pub(crate) async fn bind_endpoint(relay_mode: RelayMode) -> Result<Endpoint, String> {
    bind_endpoint_with_key(relay_mode, None).await
}

/// [`bind_endpoint`] with a fixed identity, so the node id stays the same
/// across launches (a gateway allowlist pins it); `None` makes a new one.
pub(crate) async fn bind_endpoint_with_key(
    relay_mode: RelayMode,
    secret_key: Option<SecretKey>,
) -> Result<Endpoint, String> {
    let builder = Endpoint::builder(presets::Minimal).relay_mode(relay_mode);
    let builder = match secret_key {
        Some(key) => builder.secret_key(key),
        None => builder,
    };
    builder
        .bind()
        .await
        .map_err(|e| format!("Could not start Iroh endpoint: {e}"))
}

/// The close code a buzz-host gateway sends a node id it hasn't approved
/// (`ERR_NOT_ALLOWED` in buzz-host's iroh-bridge).
pub(crate) const GATEWAY_NOT_ALLOWED: u32 = 3;

/// Tells the gateway at `addr` what this device is (`body`, a small JSON
/// object): a connection on [`HELLO_ALPN`], one unidirectional stream, then
/// wait for the gateway to close. Display text only on the gateway's side.
/// Delivered only when the gateway closes with its "read it" close
/// ([`hello_delivered`]); any other close (a busy gateway, say) is an error.
pub(crate) async fn send_hello(
    endpoint: &Endpoint,
    addr: EndpointAddr,
    body: &[u8],
) -> Result<(), String> {
    tokio::time::timeout(HELLO_TIMEOUT, async {
        let conn = endpoint
            .connect(addr, HELLO_ALPN)
            .await
            .map_err(|e| e.to_string())?;
        let mut send = conn.open_uni().await.map_err(|e| e.to_string())?;
        send.write_all(body).await.map_err(|e| e.to_string())?;
        send.finish().map_err(|e| e.to_string())?;
        // The gateway closes once it has read the stream.
        match conn.closed().await {
            error if hello_delivered(&error) => Ok(()),
            error => Err(error.to_string()),
        }
    })
    .await
    .map_err(|_| "timed out".to_owned())?
}

/// Whether `error` is the close a buzz-host gateway sends once it has read a
/// hello: code 0, reason "thanks". It closes with other reasons too ("busy"
/// under load, "shutdown"), and those mean it wasn't kept.
pub(crate) fn hello_delivered(error: &ConnectionError) -> bool {
    matches!(error, ConnectionError::ApplicationClosed(close)
        if close.error_code == VarInt::from_u32(0) && close.reason.as_ref() == b"thanks")
}

/// ALPN of pairing this device with a gateway (buzz-host's `PAIR_ALPN`): one
/// bi-stream of newline-separated JSON. This device sends `{offer, proof,
/// commit, description, app}`, the gateway its nonce, this device its nonce
/// (`{reveal}`); then the gateway sends `{"status": ...}` lines.
pub const PAIR_ALPN: &[u8] = b"buzz-gateway/pair/1";
/// How long pairing may wait for the owner (an offer lives 10 minutes).
const PAIR_TIMEOUT: Duration = Duration::from_secs(11 * 60);
/// Largest status line read from the gateway.
const MAX_PAIR_LINE: usize = 256;

const PAIR_PROOF_LABEL: &[u8] = b"buzz-gateway/pair/1 proof\0";
const PAIR_CODE_LABEL: &[u8] = b"buzz-gateway/pair/1 code\0";
const PAIR_OFFER_LABEL: &[u8] = b"buzz-gateway/pair/1 offer\0";
const PAIR_COMMIT_LABEL: &[u8] = b"buzz-gateway/pair/1 commit\0";
const PAIR_APPROVED_LABEL: &[u8] = b"buzz-gateway/pair/1 approved\0";

/// The gateway's refusal reasons the app knows; anything else is shown as a
/// plain refusal, never as the gateway's text.
const PAIR_REASONS: &[&str] = &["expired", "used", "cancelled", "wrong", "unknown", "busy"];

fn pair_mac(secret: &[u8; 32], label: &[u8], parts: &[&[u8]]) -> hmac::Hmac<sha2::Sha256> {
    use hmac::{Hmac, KeyInit, Mac};
    let mut mac = <Hmac<sha2::Sha256> as KeyInit>::new_from_slice(secret).expect("any key length");
    mac.update(label);
    for part in parts {
        mac.update(part);
    }
    mac
}

fn pair_mac_bytes(secret: &[u8; 32], label: &[u8], parts: &[&[u8]]) -> [u8; 32] {
    use hmac::Mac;
    let mut out = [0u8; 32];
    out.copy_from_slice(&pair_mac(secret, label, parts).finalize().into_bytes());
    out
}

/// A pairing secret from a link: 32 bytes, base64url.
pub(crate) fn pair_secret(raw: &str) -> Result<[u8; 32], String> {
    URL_SAFE_NO_PAD
        .decode(raw.trim())
        .ok()
        .and_then(|bytes| bytes.try_into().ok())
        .ok_or_else(|| "This pairing link is damaged.".to_owned())
}

/// The offer's public id: 16 hex characters of a hash of the secret.
pub(crate) fn pair_offer_id(secret: &[u8; 32]) -> String {
    use sha2::Digest as _;
    let mut hasher = sha2::Sha256::new();
    hasher.update(PAIR_OFFER_LABEL);
    hasher.update(secret);
    hasher.finalize()[..8]
        .iter()
        .map(|b| format!("{b:02x}"))
        .collect()
}

/// What proves to the gateway that this device holds the secret, bound to
/// both node ids.
pub(crate) fn pair_proof(
    secret: &[u8; 32],
    gateway: &iroh::EndpointId,
    device: &iroh::EndpointId,
) -> [u8; 32] {
    pair_mac_bytes(
        secret,
        PAIR_PROOF_LABEL,
        &[gateway.as_bytes(), device.as_bytes()],
    )
}

/// This device's commitment to its nonce, sent before it sees the gateway's.
pub(crate) fn pair_commit(device_nonce: &[u8; 32]) -> [u8; 32] {
    use sha2::Digest as _;
    let mut hasher = sha2::Sha256::new();
    hasher.update(PAIR_COMMIT_LABEL);
    hasher.update(device_nonce);
    hasher.finalize().into()
}

/// The 6 digits this device and the owner's screen both show: from the
/// secret, both node ids and both nonces. Each side's nonce is fixed before
/// it sees the other's, so nobody in the middle can steer them.
pub(crate) fn pair_code(
    secret: &[u8; 32],
    gateway: &iroh::EndpointId,
    device: &iroh::EndpointId,
    gateway_nonce: &[u8; 32],
    device_nonce: &[u8; 32],
) -> String {
    let mac = pair_mac_bytes(
        secret,
        PAIR_CODE_LABEL,
        &[
            gateway.as_bytes(),
            device.as_bytes(),
            gateway_nonce,
            device_nonce,
        ],
    );
    let mut first = [0u8; 8];
    first.copy_from_slice(&mac[..8]);
    format!("{:06}", u64::from_be_bytes(first) % 1_000_000)
}

/// Whether `mac` (from the gateway's "approved") shows it knows the secret.
pub(crate) fn pair_approval_ok(
    secret: &[u8; 32],
    gateway: &iroh::EndpointId,
    device: &iroh::EndpointId,
    gateway_nonce: &[u8; 32],
    device_nonce: &[u8; 32],
    mac: &[u8],
) -> bool {
    use hmac::Mac;
    pair_mac(
        secret,
        PAIR_APPROVED_LABEL,
        &[
            gateway.as_bytes(),
            device.as_bytes(),
            gateway_nonce,
            device_nonce,
        ],
    )
    .verify_slice(mac)
    .is_ok()
}

/// This device's nonce for each (offer, gateway), and the gateway's nonce
/// once seen. Reopening a link reuses them: the gateway keeps the offer for
/// this device and commitment and answers with the same nonce, and a node
/// that answers differently the second time is refused.
type PairNonces = Mutex<HashMap<(String, iroh::EndpointId), ([u8; 32], Option<[u8; 32]>)>>;

fn pair_nonces() -> &'static PairNonces {
    static NONCES: std::sync::OnceLock<PairNonces> = std::sync::OnceLock::new();
    NONCES.get_or_init(Default::default)
}

/// A fresh pairing nonce from `fill`. A failed random read is an error, never
/// a fixed (all-zero) nonce.
fn new_pair_nonce(
    fill: impl FnOnce(&mut [u8]) -> Result<(), getrandom::Error>,
) -> Result<[u8; 32], String> {
    let mut nonce = [0u8; 32];
    fill(&mut nonce).map_err(|e| format!("Could not create a pairing nonce: {e}"))?;
    Ok(nonce)
}

/// `text` as one short printable line for the log.
pub(crate) fn log_line(text: &str) -> String {
    text.chars()
        .map(|c| {
            if c.is_ascii_graphic() || c == ' ' {
                c
            } else {
                '?'
            }
        })
        .take(160)
        .collect()
}

/// A known refusal reason, or `refused`.
fn pair_reason(reason: &str) -> String {
    PAIR_REASONS
        .iter()
        .find(|known| **known == reason)
        .map_or_else(|| "refused".to_owned(), |known| (*known).to_owned())
}

/// A connection error during pairing: the gateway's close reason when it is
/// a known refusal (a dial with no offer open is closed with `unknown`),
/// otherwise `unreachable`. The full error goes to the log, cleaned.
fn pair_connection_error(error: impl std::fmt::Display, close: Option<&ConnectionError>) -> String {
    if let Some(ConnectionError::ApplicationClosed(c)) = close {
        if let Ok(reason) = std::str::from_utf8(&c.reason) {
            if PAIR_REASONS.contains(&reason) {
                return reason.to_owned();
            }
        }
    }
    eprintln!(
        "buzz-desktop: pairing connection failed: {}",
        log_line(&error.to_string())
    );
    "unreachable".to_owned()
}

/// Signs a person offer's challenge (`person_pairing::person_challenge`)
/// with the person's Nostr key, giving the reveal's extra fields
/// (`person_pairing::reveal_fields`: the BIP-340 signature in hex, and for an
/// invite offer the signer and member list).
pub(crate) type PersonSigner<'a> = &'a (dyn Fn(
    [u8; 32],
) -> std::pin::Pin<
    Box<
        dyn std::future::Future<Output = Result<serde_json::Map<String, serde_json::Value>, String>>
            + Send,
    >,
> + Send
         + Sync);

/// Pairs this device with the gateway at `addr`: request with a nonce
/// commitment, the gateway's nonce, the reveal. `on_code` gets the 6 digits
/// once the gateway holds the claim; then this waits for the owner to
/// confirm. `Ok(())` once the gateway says this device is in and proves it
/// knows the secret; otherwise a known reason (`expired`, `used`,
/// `cancelled`, `wrong`, `unknown`, `busy`), `refused` or `unreachable`.
///
/// For an offer sent to a person (`person` set) there are no digits: the
/// reveal carries the person's signature over the offer id, both node ids
/// and both nonces, and buzz-host confirms on a valid one.
pub(crate) async fn pair_with_gateway(
    endpoint: &Endpoint,
    addr: EndpointAddr,
    secret: &[u8; 32],
    hello: &[u8],
    on_code: impl Fn(String),
    person: Option<PersonSigner<'_>>,
) -> Result<(), String> {
    let gateway = addr.id;
    let device = endpoint.id();
    let offer = pair_offer_id(secret);
    let key = (offer.clone(), gateway);
    let device_nonce = {
        let mut nonces = pair_nonces().lock().unwrap_or_else(|p| p.into_inner());
        if nonces.len() > 64 {
            nonces.clear();
        }
        match nonces.entry(key.clone()) {
            std::collections::hash_map::Entry::Occupied(entry) => entry.get().0,
            std::collections::hash_map::Entry::Vacant(entry) => {
                entry.insert((new_pair_nonce(getrandom::fill)?, None)).0
            }
        }
    };
    let mut request: serde_json::Value =
        serde_json::from_slice(hello).unwrap_or_else(|_| serde_json::json!({}));
    request["offer"] = offer.into();
    request["proof"] = URL_SAFE_NO_PAD
        .encode(pair_proof(secret, &gateway, &device))
        .into();
    request["commit"] = URL_SAFE_NO_PAD.encode(pair_commit(&device_nonce)).into();
    let mut body = serde_json::to_vec(&request).map_err(|e| e.to_string())?;
    body.push(b'\n');
    tokio::time::timeout(PAIR_TIMEOUT, async {
        let conn = endpoint
            .connect(addr, PAIR_ALPN)
            .await
            .map_err(|e| pair_connection_error(e, None))?;
        let failed = |e: &dyn std::fmt::Display| {
            let close = conn.close_reason();
            pair_connection_error(e, close.as_ref())
        };
        let (mut send, recv) = conn.open_bi().await.map_err(|e| failed(&e))?;
        send.write_all(&body).await.map_err(|e| failed(&e))?;
        let mut lines = tokio::io::BufReader::new(recv.take(64 * MAX_PAIR_LINE as u64));
        let mut gateway_nonce: Option<[u8; 32]> = None;
        let mut code: Option<String> = None;
        let result = loop {
            let mut line = String::new();
            let read = tokio::io::AsyncBufReadExt::read_line(&mut lines, &mut line)
                .await
                .map_err(|e| failed(&e))?;
            if read == 0 || line.len() > MAX_PAIR_LINE {
                break Err(failed(&"the gateway ended the pairing"));
            }
            let Ok(status) = serde_json::from_str::<serde_json::Value>(line.trim()) else {
                break Err("refused".to_owned());
            };
            match (status["status"].as_str(), gateway_nonce, code.as_ref()) {
                (Some("nonce"), None, _) => {
                    let Some(theirs) = status["nonce"]
                        .as_str()
                        .and_then(|n| URL_SAFE_NO_PAD.decode(n).ok())
                        .and_then(|n| <[u8; 32]>::try_from(n).ok())
                    else {
                        break Err("refused".to_owned());
                    };
                    // A node that answered with another nonce before (on
                    // this or a parallel attempt) is trying to draw a
                    // second code. Read and record under one lock.
                    {
                        let mut nonces = pair_nonces().lock().unwrap_or_else(|p| p.into_inner());
                        let before = nonces.get(&key).and_then(|(_, seen)| *seen);
                        if before.is_some_and(|before| before != theirs) {
                            break Err("wrong".to_owned());
                        }
                        nonces.insert(key.clone(), (device_nonce, Some(theirs)));
                    }
                    gateway_nonce = Some(theirs);
                    let mut reveal = serde_json::json!({
                        "reveal": URL_SAFE_NO_PAD.encode(device_nonce),
                    });
                    if let Some(sign) = person {
                        let challenge = crate::person_pairing::person_challenge(
                            &pair_offer_id(secret),
                            &gateway,
                            &device,
                            &theirs,
                            &device_nonce,
                        );
                        match sign(challenge).await {
                            Ok(fields) => {
                                for (name, value) in fields {
                                    if name != "reveal" {
                                        reveal[name] = value;
                                    }
                                }
                            }
                            Err(_) => break Err("refused".to_owned()),
                        }
                    }
                    let mut reveal = reveal.to_string().into_bytes();
                    reveal.push(b'\n');
                    send.write_all(&reveal).await.map_err(|e| failed(&e))?;
                    let _ = send.finish();
                }
                (Some("waiting"), Some(theirs), None) => {
                    let digits = pair_code(secret, &gateway, &device, &theirs, &device_nonce);
                    // A person's device shows no digits: its signature confirms.
                    if person.is_none() {
                        on_code(digits.clone());
                    }
                    code = Some(digits);
                }
                (Some("waiting"), Some(_), Some(_)) => {}
                (Some("approved"), Some(theirs), Some(_)) => {
                    let mac = status["mac"]
                        .as_str()
                        .and_then(|m| URL_SAFE_NO_PAD.decode(m).ok())
                        .unwrap_or_default();
                    break if pair_approval_ok(
                        secret,
                        &gateway,
                        &device,
                        &theirs,
                        &device_nonce,
                        &mac,
                    ) {
                        Ok(())
                    } else {
                        Err("wrong".to_owned())
                    };
                }
                (Some("refused"), _, _) => {
                    break Err(pair_reason(status["reason"].as_str().unwrap_or_default()));
                }
                // Out of order (say, "approved" before any code): not a
                // gateway that follows the protocol.
                _ => break Err("refused".to_owned()),
            }
        };
        conn.close(0u32.into(), b"done");
        if result.is_ok() {
            pair_nonces()
                .lock()
                .unwrap_or_else(|p| p.into_inner())
                .remove(&key);
        }
        result
    })
    .await
    .map_err(|_| "expired".to_owned())?
}

/// Whether `error` is a gateway refusing this node id.
pub(crate) fn not_allowed(error: &ConnectionError) -> bool {
    matches!(error, ConnectionError::ApplicationClosed(close)
        if close.error_code == VarInt::from_u32(GATEWAY_NOT_ALLOWED))
}

/// Loads this install's iroh key from `path` (32 raw bytes), creating it
/// (mode 0600, written to a temp file and renamed) when it doesn't exist.
/// A key file that group or others can read is made private (chmod 0600)
/// before it is used, and refused if that fails. A file of the wrong size
/// is moved aside (kept as `<name>.corrupt-<unix secs>`, never deleted) and
/// a new key is created: the device then needs approving again.
pub(crate) fn load_or_create_device_key(path: &Path) -> Result<SecretKey, String> {
    match std::fs::read(path) {
        Ok(bytes) => {
            make_private(path)?;
            match <[u8; 32]>::try_from(bytes.as_slice()) {
                Ok(bytes) => Ok(SecretKey::from_bytes(&bytes)),
                Err(_) => {
                    let secs = std::time::SystemTime::now()
                        .duration_since(std::time::UNIX_EPOCH)
                        .map_or(0, |d| d.as_secs());
                    let mut aside = path.as_os_str().to_owned();
                    aside.push(format!(".corrupt-{secs}"));
                    std::fs::rename(path, &aside)
                        .map_err(|e| format!("Could not move aside {}: {e}", path.display()))?;
                    eprintln!(
                        "[relay-route] the device key file was damaged: kept it aside and made a new key (approve this device again)"
                    );
                    create_device_key(path)
                }
            }
        }
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => create_device_key(path),
        Err(error) => Err(format!("{}: {error}", path.display())),
    }
}

/// Make an existing key file 0600 if group or others can access it.
fn make_private(path: &Path) -> Result<(), String> {
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt as _;
        let mode = std::fs::metadata(path)
            .map_err(|e| format!("{}: {e}", path.display()))?
            .permissions()
            .mode();
        if mode & 0o077 != 0 {
            std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o600)).map_err(
                |e| {
                    format!(
                    "{} is accessible by group/others (mode {:o}) and can't be made private: {e}",
                    path.display(),
                    mode & 0o777
                )
                },
            )?;
            eprintln!(
                "[relay-route] made the device key private (it was mode {:o})",
                mode & 0o777
            );
        }
    }
    #[cfg(not(unix))]
    let _ = path;
    Ok(())
}

fn create_device_key(path: &Path) -> Result<SecretKey, String> {
    let mut bytes = [0u8; 32];
    getrandom::fill(&mut bytes).map_err(|e| format!("Could not create a key: {e}"))?;
    write_private(path, &bytes)?;
    // Another instance may have raced us: use what is on disk.
    let stored = std::fs::read(path).map_err(|e| format!("{}: {e}", path.display()))?;
    let stored: [u8; 32] = stored
        .as_slice()
        .try_into()
        .map_err(|_| format!("{} must hold 32 bytes", path.display()))?;
    Ok(SecretKey::from_bytes(&stored))
}

fn write_private(path: &Path, bytes: &[u8]) -> Result<(), String> {
    use std::io::Write as _;
    if let Some(dir) = path.parent() {
        std::fs::create_dir_all(dir).map_err(|e| format!("{}: {e}", dir.display()))?;
    }
    let mut nonce = [0u8; 4];
    let _ = getrandom::fill(&mut nonce);
    let tmp = path.with_extension(format!(
        "tmp.{}.{:02x}{:02x}{:02x}{:02x}",
        std::process::id(),
        nonce[0],
        nonce[1],
        nonce[2],
        nonce[3]
    ));
    let result = (|| {
        let mut options = std::fs::OpenOptions::new();
        options.write(true).create_new(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt as _;
            options.mode(0o600);
        }
        let mut file = options.open(&tmp)?;
        file.write_all(bytes)?;
        file.sync_all()?;
        std::fs::rename(&tmp, path)
    })();
    if result.is_err() {
        let _ = std::fs::remove_file(&tmp);
    }
    result.map_err(|e| format!("Could not save {}: {e}", path.display()))
}

impl Tunnel {
    async fn start(relay_mode: RelayMode) -> Result<Self, String> {
        let endpoint = bind_endpoint(relay_mode).await?;
        let listener = TcpListener::bind((Ipv4Addr::LOCALHOST, 0))
            .await
            .map_err(|e| format!("Could not bind Iroh tunnel listener: {e}"))?;
        let port = listener
            .local_addr()
            .map_err(|e| format!("Could not read Iroh tunnel port: {e}"))?
            .port();
        let mut secret = [0u8; 32];
        getrandom::fill(&mut secret).map_err(|e| format!("Could not create tunnel secret: {e}"))?;
        let shared = Arc::new(Shared {
            endpoint,
            secret: secret.iter().map(|b| format!("{b:02x}")).collect(),
            machines: Mutex::default(),
        });
        let accept = tokio::spawn(accept_loop(listener, shared.clone()));
        Ok(Self {
            shared,
            port,
            accept,
        })
    }

    /// Registers `addr` for `machine_id`, dropping a pooled connection to a
    /// different address, and returns the WebView URL for `path`.
    fn route(&self, machine_id: &str, addr: EndpointAddr, path: &str) -> String {
        let mut machines = self.shared.machines.lock().unwrap();
        if machines.get(machine_id).is_none_or(|m| m.addr != addr) {
            if let Some(old) = machines.insert(
                machine_id.to_owned(),
                Machine {
                    addr,
                    connection: ConnectionSlot::default(),
                },
            ) {
                close_slot(&old.connection);
            }
        }
        format!(
            "ws://127.0.0.1:{}/t/{}/{machine_id}{path}",
            self.port, self.shared.secret
        )
    }

    fn disconnect(&self, machine_id: &str) {
        if let Some(old) = self.shared.machines.lock().unwrap().remove(machine_id) {
            close_slot(&old.connection);
        }
    }
}

fn close_slot(slot: &ConnectionSlot) {
    if let Ok(mut slot) = slot.try_lock() {
        if let Some(conn) = slot.take() {
            conn.close(0u32.into(), b"route changed");
        }
    }
    // A dial in progress keeps its slot; the slot is unreachable once removed.
}

async fn accept_loop(listener: TcpListener, shared: Arc<Shared>) {
    loop {
        match listener.accept().await {
            Ok((socket, _)) => {
                tokio::spawn(serve(socket, shared.clone()));
            }
            Err(error) => {
                eprintln!("Iroh tunnel accept failed: {error}");
                tokio::time::sleep(Duration::from_millis(100)).await;
            }
        }
    }
}

async fn respond(socket: &mut TcpStream, status: &str, message: &str) {
    let response = format!(
        "HTTP/1.1 {status}\r\nContent-Type: text/plain; charset=utf-8\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{message}",
        message.len()
    );
    let _ = socket.write_all(response.as_bytes()).await;
    let _ = socket.shutdown().await;
}

/// Reads the HTTP request head; returns it and any bytes read past it.
async fn read_head(socket: &mut TcpStream) -> Option<(String, Vec<u8>)> {
    let mut buffer = Vec::with_capacity(1024);
    let mut chunk = [0u8; 2048];
    loop {
        let read = socket.read(&mut chunk).await.ok()?;
        if read == 0 {
            return None;
        }
        buffer.extend_from_slice(&chunk[..read]);
        if let Some(end) = buffer.windows(4).position(|w| w == b"\r\n\r\n") {
            let rest = buffer.split_off(end + 4);
            return Some((String::from_utf8(buffer).ok()?, rest));
        }
        if buffer.len() > MAX_HEAD_LEN {
            return None;
        }
    }
}

enum Rejection {
    BadRequest,
    Forbidden,
    NotFound,
}

/// Checks the request and returns the machine and the head rewritten for it.
fn authorize(shared: &Shared, head: &str) -> Result<(String, String), Rejection> {
    let (request_line, headers) = head.split_once("\r\n").ok_or(Rejection::BadRequest)?;
    let mut parts = request_line.split(' ');
    let (Some(method), Some(target), Some(version), None) =
        (parts.next(), parts.next(), parts.next(), parts.next())
    else {
        return Err(Rejection::BadRequest);
    };
    let origin = headers.split("\r\n").find_map(|line| {
        let (name, value) = line.split_once(':')?;
        name.trim()
            .eq_ignore_ascii_case("origin")
            .then(|| value.trim())
    });
    if !origin.is_some_and(|origin| ALLOWED_ORIGINS.contains(&origin)) {
        return Err(Rejection::Forbidden);
    }
    let routed = target.strip_prefix("/t/").ok_or(Rejection::Forbidden)?;
    let (secret, routed) = routed.split_once('/').ok_or(Rejection::Forbidden)?;
    if !constant_time_eq(secret.as_bytes(), shared.secret.as_bytes()) {
        return Err(Rejection::Forbidden);
    }
    let split = routed.find(['/', '?']).unwrap_or(routed.len());
    let (machine_id, rest) = routed.split_at(split);
    if !shared.machines.lock().unwrap().contains_key(machine_id) {
        return Err(Rejection::NotFound);
    }
    let rest = match rest {
        "" => "/".to_owned(),
        query if query.starts_with('?') => format!("/{query}"),
        path => path.to_owned(),
    };
    Ok((
        machine_id.to_owned(),
        format!("{method} {rest} {version}\r\n{headers}"),
    ))
}

async fn serve(mut socket: TcpStream, shared: Arc<Shared>) {
    let Ok(Some((head, body))) = tokio::time::timeout(HEAD_TIMEOUT, read_head(&mut socket)).await
    else {
        return respond(&mut socket, "400 Bad Request", "Bad request").await;
    };
    let (machine_id, head) = match authorize(&shared, &head) {
        Ok(routed) => routed,
        Err(Rejection::BadRequest) => {
            return respond(&mut socket, "400 Bad Request", "Bad request").await
        }
        Err(Rejection::Forbidden) => {
            return respond(&mut socket, "403 Forbidden", "Forbidden").await
        }
        Err(Rejection::NotFound) => {
            return respond(&mut socket, "404 Not Found", "Unknown machine").await
        }
    };
    let (mut send, recv) = match open_stream(&shared, &machine_id).await {
        Ok(stream) => stream,
        Err(error) => return respond(&mut socket, "502 Bad Gateway", &error).await,
    };
    if send.write_all(head.as_bytes()).await.is_err() || send.write_all(&body).await.is_err() {
        return respond(&mut socket, "502 Bad Gateway", "Iroh stream closed").await;
    }
    let mut remote = tokio::io::join(recv, send);
    let _ = tokio::io::copy_bidirectional(&mut socket, &mut remote).await;
}

/// Opens a bi-stream on the machine's pooled connection, dialing (once more
/// if the pooled connection turns out to be dead) as needed.
async fn open_stream(
    shared: &Shared,
    machine_id: &str,
) -> Result<(iroh::endpoint::SendStream, iroh::endpoint::RecvStream), String> {
    let (addr, slot) = {
        let machines = shared.machines.lock().unwrap();
        let machine = machines.get(machine_id).ok_or("Unknown machine")?;
        (machine.addr.clone(), machine.connection.clone())
    };
    open_pooled(&shared.endpoint, &addr, ALPN, &slot, DIAL_TIMEOUT, None).await
}

/// Called with every connection a pool dials, before it's used.
type OnDial<'a> = Option<&'a (dyn Fn(&Connection) + Sync)>;

/// Opens a bi-stream on `slot`'s pooled connection to `addr`, dialing (once
/// more if the pooled connection turns out to be dead) as needed.
async fn open_pooled(
    endpoint: &Endpoint,
    addr: &EndpointAddr,
    alpn: &[u8],
    slot: &ConnectionSlot,
    dial_timeout: Duration,
    on_dial: OnDial<'_>,
) -> Result<(iroh::endpoint::SendStream, iroh::endpoint::RecvStream), String> {
    let mut slot = slot.lock().await;
    for _ in 0..2 {
        let conn = pooled(endpoint, addr, alpn, &mut slot, dial_timeout, on_dial).await?;
        match conn.open_bi().await {
            Ok(stream) => return Ok(stream),
            Err(_) => *slot = None,
        }
    }
    Err("Could not open an Iroh stream".into())
}

/// The slot's live connection, dialing `addr` when there is none.
async fn pooled(
    endpoint: &Endpoint,
    addr: &EndpointAddr,
    alpn: &[u8],
    slot: &mut Option<Connection>,
    dial_timeout: Duration,
    on_dial: OnDial<'_>,
) -> Result<Connection, String> {
    if let Some(conn) = slot.as_ref().filter(|c| c.close_reason().is_none()) {
        return Ok(conn.clone());
    }
    let conn = tokio::time::timeout(dial_timeout, endpoint.connect(addr.clone(), alpn))
        .await
        .map_err(|_| "Timed out connecting over Iroh".to_owned())?
        .map_err(|e| format!("Could not connect over Iroh: {e}"))?;
    if let Some(on_dial) = on_dial {
        on_dial(&conn);
    }
    Ok(slot.insert(conn).clone())
}

struct RawShared {
    endpoint: Endpoint,
    addr: EndpointAddr,
    alpn: Vec<u8>,
    connection: ConnectionSlot,
    /// Bounds every dial, the pooled redials of in-flight streams included,
    /// so [`RawTunnel::connect`] never waits behind a slow one for long.
    dial_timeout: Duration,
    /// Why a stream last ended before the gateway sent anything back, such as
    /// a gateway that is up but can't reach what it forwards to.
    failure: Mutex<Option<String>>,
    /// The gateway closed our last connection because it hasn't approved
    /// this node id; cleared once a stream gets an answer.
    refused: AtomicBool,
}

impl RawShared {
    /// Watches a newly dialed connection for the gateway's "not approved" close.
    fn watch(self: &Arc<Self>, conn: &Connection) {
        let shared = Arc::downgrade(self);
        let conn = conn.clone();
        tokio::spawn(async move {
            let error = conn.closed().await;
            if not_allowed(&error) {
                if let Some(shared) = shared.upgrade() {
                    eprintln!(
                        "Iroh raw tunnel: the gateway hasn't approved this device (node id {})",
                        shared.endpoint.id()
                    );
                    shared.refused.store(true, Ordering::Relaxed);
                }
            }
        });
    }

    fn fail(&self, reason: String) {
        eprintln!("Iroh raw tunnel stream failed: {reason}");
        self.failure
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .get_or_insert(reason);
    }
}

/// Raw-stream mode: a loopback TCP port whose every connection is piped,
/// byte for byte, onto a bi-stream of one pooled iroh connection to `addr` on
/// `alpn`, such as a buzz-host gateway's `GATEWAY_ALPN`. Nothing is parsed or
/// rewritten, so TLS runs end to end between the local client and whatever
/// the gateway forwards to. Like any loopback port, other local processes can
/// open it; they reach only what this node may already reach.
pub(crate) struct RawTunnel {
    shared: Arc<RawShared>,
    port: u16,
    accept: tokio::task::JoinHandle<()>,
}

impl Drop for RawTunnel {
    fn drop(&mut self) {
        self.accept.abort();
        close_slot(&self.shared.connection);
    }
}

impl RawTunnel {
    pub(crate) async fn start(
        endpoint: Endpoint,
        addr: EndpointAddr,
        alpn: &[u8],
        dial_timeout: Duration,
    ) -> Result<Self, String> {
        let listener = TcpListener::bind((Ipv4Addr::LOCALHOST, 0))
            .await
            .map_err(|e| format!("Could not bind Iroh tunnel listener: {e}"))?;
        let port = listener
            .local_addr()
            .map_err(|e| format!("Could not read Iroh tunnel port: {e}"))?
            .port();
        let shared = Arc::new(RawShared {
            endpoint,
            addr,
            alpn: alpn.to_vec(),
            connection: ConnectionSlot::default(),
            dial_timeout,
            failure: Mutex::default(),
            refused: AtomicBool::new(false),
        });
        let accept = tokio::spawn(raw_accept_loop(listener, shared.clone()));
        Ok(Self {
            shared,
            port,
            accept,
        })
    }

    /// The loopback address to connect to instead of the remote host.
    pub(crate) fn local_addr(&self) -> SocketAddr {
        SocketAddr::from((Ipv4Addr::LOCALHOST, self.port))
    }

    /// Sends the gateway this device's hello ([`send_hello`]) when awaited;
    /// the caller decides what a failure (an older gateway, say) means.
    pub(crate) fn hello(
        &self,
        body: Vec<u8>,
    ) -> impl std::future::Future<Output = Result<(), String>> + Send + 'static {
        let shared = self.shared.clone();
        async move { send_hello(&shared.endpoint, shared.addr.clone(), &body).await }
    }

    /// How the pooled connection carries data now, e.g. `direct 12 ms`,
    /// `relay 80 ms` or `none` (still connecting or closed).
    pub(crate) fn path(&self) -> String {
        let Ok(slot) = self.shared.connection.try_lock() else {
            return "none".into();
        };
        let path = match slot.as_ref().filter(|c| c.close_reason().is_none()) {
            Some(conn) => tunnel_path(
                conn.paths()
                    .iter()
                    .map(|p| (p.is_selected(), p.is_ip(), p.is_relay(), p.rtt())),
            ),
            None => TunnelPath::NONE,
        };
        match path.rtt_ms {
            Some(ms) => format!("{} path, {ms} ms", path.path),
            None => format!("{} path", path.path),
        }
    }

    /// Makes sure a live connection is pooled, dialing if needed, so a caller
    /// can fall back before handing out the port. Waiting for a dial already
    /// in progress counts against the same timeout.
    pub(crate) async fn connect(&self) -> Result<(), String> {
        let shared = &self.shared;
        let watch = |conn: &Connection| shared.watch(conn);
        tokio::time::timeout(shared.dial_timeout, async {
            let mut slot = shared.connection.lock().await;
            pooled(
                &shared.endpoint,
                &shared.addr,
                &shared.alpn,
                &mut slot,
                shared.dial_timeout,
                Some(&watch),
            )
            .await
        })
        .await
        .map_err(|_| "Timed out connecting over Iroh".to_owned())?
        .map(drop)
    }

    /// Whether the gateway refused this node id on the last connection (it
    /// hasn't approved this device yet). Cleared when a stream gets an answer.
    pub(crate) fn refused(&self) -> bool {
        self.shared.refused.load(Ordering::Relaxed)
    }

    /// Whether a stream failed before the gateway answered since the last
    /// [`RawTunnel::take_failure`], without taking it.
    pub(crate) fn failed(&self) -> bool {
        self.shared
            .failure
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .is_some()
    }

    /// Takes the reason a stream last failed before the gateway answered, if
    /// one did since the last call.
    pub(crate) fn take_failure(&self) -> Option<String> {
        self.shared
            .failure
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .take()
    }
}

/// The gateway side of a raw stream: marks the tunnel failed when it ends
/// before sending a byte.
struct Answered<R> {
    inner: R,
    answered: bool,
    shared: Arc<RawShared>,
}

impl<R: tokio::io::AsyncRead + Unpin> tokio::io::AsyncRead for Answered<R> {
    fn poll_read(
        mut self: std::pin::Pin<&mut Self>,
        cx: &mut std::task::Context<'_>,
        buf: &mut tokio::io::ReadBuf<'_>,
    ) -> std::task::Poll<std::io::Result<()>> {
        let before = buf.filled().len();
        let polled = std::pin::Pin::new(&mut self.inner).poll_read(cx, buf);
        if !self.answered {
            match &polled {
                std::task::Poll::Ready(Ok(())) if buf.filled().len() > before => {
                    self.answered = true;
                    self.shared.refused.store(false, Ordering::Relaxed);
                }
                std::task::Poll::Ready(Ok(())) => {
                    self.answered = true;
                    self.shared
                        .fail("the gateway closed the stream without answering".into());
                }
                std::task::Poll::Ready(Err(error)) => {
                    self.answered = true;
                    self.shared.fail(format!(
                        "the gateway stream failed before answering: {error}"
                    ));
                }
                std::task::Poll::Pending => {}
            }
        }
        polled
    }
}

async fn raw_accept_loop(listener: TcpListener, shared: Arc<RawShared>) {
    loop {
        match listener.accept().await {
            Ok((socket, _)) => {
                tokio::spawn(raw_serve(socket, shared.clone()));
            }
            Err(error) => {
                eprintln!("Iroh tunnel accept failed: {error}");
                tokio::time::sleep(Duration::from_millis(100)).await;
            }
        }
    }
}

async fn raw_serve(mut socket: TcpStream, shared: Arc<RawShared>) {
    let _ = socket.set_nodelay(true);
    // Only a client that sends something gets a stream, so a connection
    // opened and closed unused never counts as a gateway failure.
    if !matches!(socket.peek(&mut [0]).await, Ok(1..)) {
        return;
    }
    let watch = |conn: &Connection| shared.watch(conn);
    let (send, recv) = match open_pooled(
        &shared.endpoint,
        &shared.addr,
        &shared.alpn,
        &shared.connection,
        shared.dial_timeout,
        Some(&watch),
    )
    .await
    {
        Ok(stream) => stream,
        Err(error) => {
            shared.fail(error);
            // The client sees a closed connection, as for a refused TCP dial.
            return;
        }
    };
    let recv = Answered {
        inner: recv,
        answered: false,
        shared: shared.clone(),
    };
    let mut remote = tokio::io::join(recv, send);
    let _ = tokio::io::copy_bidirectional(&mut socket, &mut remote).await;
}

/// How a pooled connection currently carries data, for the Machines page.
#[derive(Debug, Clone, Copy, PartialEq, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TunnelPath {
    /// `"direct"`, `"relay"`, or `"none"` when there is no live connection.
    path: &'static str,
    #[serde(skip_serializing_if = "Option::is_none")]
    rtt_ms: Option<u64>,
}

impl TunnelPath {
    const NONE: Self = Self {
        path: "none",
        rtt_ms: None,
    };
}

/// One open path of a connection: (selected, direct IP, relay, round trip).
type PathSample = (bool, bool, bool, Duration);

/// Maps a connection's open paths to the selected one's kind and round trip.
/// No selected path (still connecting, or closed) reads as `"none"`.
fn tunnel_path(paths: impl IntoIterator<Item = PathSample>) -> TunnelPath {
    paths
        .into_iter()
        .find(|(selected, ..)| *selected)
        .and_then(|(_, ip, relay, rtt)| {
            let path = if ip {
                "direct"
            } else if relay {
                "relay"
            } else {
                return None;
            };
            Some(TunnelPath {
                path,
                rtt_ms: (!rtt.is_zero()).then(|| rtt.as_millis().try_into().unwrap_or(u64::MAX)),
            })
        })
        .unwrap_or(TunnelPath::NONE)
}

impl Tunnel {
    /// Reads the machine's pooled connection without dialing.
    fn path(&self, machine_id: &str) -> TunnelPath {
        let slot = match self.shared.machines.lock().unwrap().get(machine_id) {
            Some(machine) => machine.connection.clone(),
            None => return TunnelPath::NONE,
        };
        // A dial in progress holds the slot; that's not a measurement yet.
        let Ok(slot) = slot.try_lock() else {
            return TunnelPath::NONE;
        };
        match slot.as_ref().filter(|c| c.close_reason().is_none()) {
            Some(conn) => tunnel_path(
                conn.paths()
                    .iter()
                    .map(|p| (p.is_selected(), p.is_ip(), p.is_relay(), p.rtt())),
            ),
            None => TunnelPath::NONE,
        }
    }
}

/// Tauri state: the tunnel starts on first use.
#[derive(Default)]
pub struct IrohTunnelManager {
    tunnel: tokio::sync::OnceCell<Tunnel>,
}

impl IrohTunnelManager {
    async fn endpoint_url(
        &self,
        machine_id: &str,
        endpoint_addr: &str,
        path: &str,
    ) -> Result<String, String> {
        validate_machine_id(machine_id)?;
        validate_path(path)?;
        let policy = relay_policy()?;
        let addr = validate_endpoint_addr(endpoint_addr, &policy)?;
        let tunnel = self
            .tunnel
            .get_or_try_init(|| Tunnel::start(policy.relay_mode()))
            .await?;
        Ok(tunnel.route(machine_id, addr, path))
    }
}

#[tauri::command]
pub fn iroh_tunnel_available() -> bool {
    relay_policy().is_ok()
}

#[tauri::command]
pub async fn iroh_tunnel_endpoint(
    tunnel: tauri::State<'_, IrohTunnelManager>,
    machine_id: String,
    endpoint_addr: String,
    path: Option<String>,
) -> Result<String, String> {
    tunnel
        .endpoint_url(&machine_id, &endpoint_addr, path.as_deref().unwrap_or(""))
        .await
}

#[tauri::command]
pub fn iroh_tunnel_disconnect(
    tunnel: tauri::State<'_, IrohTunnelManager>,
    machine_id: String,
) -> Result<(), String> {
    validate_machine_id(&machine_id)?;
    if let Some(tunnel) = tunnel.tunnel.get() {
        tunnel.disconnect(&machine_id);
    }
    Ok(())
}

/// How the machine's pooled Iroh connection carries data right now. Read-only:
/// never dials.
#[tauri::command]
pub fn iroh_tunnel_path(
    tunnel: tauri::State<'_, IrohTunnelManager>,
    machine_id: String,
) -> Result<TunnelPath, String> {
    validate_machine_id(&machine_id)?;
    Ok(tunnel
        .tunnel
        .get()
        .map_or(TunnelPath::NONE, |tunnel| tunnel.path(&machine_id)))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn pair_nonce_fails_when_the_random_read_fails() {
        let error = new_pair_nonce(|_| Err(getrandom::Error::UNSUPPORTED)).unwrap_err();
        assert!(
            error.starts_with("Could not create a pairing nonce"),
            "{error}"
        );
        let nonce = new_pair_nonce(|buf| {
            buf.fill(9);
            Ok(())
        })
        .unwrap();
        assert_eq!(nonce, [9u8; 32]);
    }

    /// The same vectors as buzz-host's gateway (iroh-bridge/src/pairing.rs)
    /// and server (gateway-pairing.test.mjs): all three derive the same
    /// offer id, proof, commitment, code and approval MAC.
    #[test]
    fn pairing_matches_the_gateways_known_vectors() {
        let secret = [7u8; 32];
        let gateway = SecretKey::from_bytes(&[1u8; 32]).public();
        let device = SecretKey::from_bytes(&[2u8; 32]).public();
        let (gateway_nonce, device_nonce) = ([4u8; 32], [5u8; 32]);
        assert_eq!(pair_offer_id(&secret), "38de6d2888e4df6b");
        assert_eq!(
            URL_SAFE_NO_PAD.encode(pair_proof(&secret, &gateway, &device)),
            "2HwHREUZQasTaxBZahZ-iFvmXO6qIG_NFNryVIiPWvc"
        );
        assert_eq!(
            URL_SAFE_NO_PAD.encode(pair_commit(&device_nonce)),
            "8zEDP-SoEdHp3_fJaOhxYAh6LCDJxIzXiTcdf7zTQVk"
        );
        assert_eq!(
            pair_code(&secret, &gateway, &device, &gateway_nonce, &device_nonce),
            "917783"
        );
        let mac = URL_SAFE_NO_PAD
            .decode("-rYTxcBJd8xcEQsRxrnU8mYxRwIPloS8uM6v2wfQgeo")
            .unwrap();
        assert!(pair_approval_ok(
            &secret,
            &gateway,
            &device,
            &gateway_nonce,
            &device_nonce,
            &mac
        ));
        assert!(!pair_approval_ok(
            &[8u8; 32],
            &gateway,
            &device,
            &gateway_nonce,
            &device_nonce,
            &mac
        ));
        assert_eq!(
            pair_secret("BwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwc"),
            Ok(secret)
        );
        assert!(pair_secret("short").is_err());
        // Another node or nonce gives other digits.
        let other = SecretKey::from_bytes(&[3u8; 32]).public();
        assert_ne!(
            pair_code(&secret, &other, &device, &gateway_nonce, &device_nonce),
            "917783"
        );
        assert_ne!(
            pair_code(&secret, &gateway, &other, &gateway_nonce, &device_nonce),
            "917783"
        );
        assert_ne!(
            pair_code(&secret, &gateway, &device, &device_nonce, &device_nonce),
            "917783"
        );
        assert_eq!(pair_reason("expired"), "expired");
        assert_eq!(pair_reason("Pay \u{202e} here"), "refused");
        assert_eq!(log_line("a\nb\u{202e}c"), "a?b?c");
    }

    fn encode(addr: &EndpointAddr) -> String {
        URL_SAFE_NO_PAD.encode(serde_json::to_vec(addr).unwrap())
    }

    fn addr_with(transports: impl IntoIterator<Item = TransportAddr>) -> EndpointAddr {
        let mut addr = EndpointAddr::new(iroh::SecretKey::generate().public());
        addr.addrs.extend(transports);
        addr
    }

    #[test]
    fn only_the_gateways_thanks_close_delivers_a_hello() {
        let closed = |code: u32, reason: &'static [u8]| {
            ConnectionError::ApplicationClosed(iroh::endpoint::ApplicationClose {
                error_code: VarInt::from_u32(code),
                reason: reason.to_vec().into(),
            })
        };
        assert!(hello_delivered(&closed(0, b"thanks")));
        assert!(!hello_delivered(&closed(1, b"busy")));
        assert!(!hello_delivered(&closed(1, b"too many connections")));
        assert!(!hello_delivered(&closed(0, b"shutdown")));
        assert!(!hello_delivered(&closed(0, b"unsupported alpn")));
        assert!(!hello_delivered(&closed(
            GATEWAY_NOT_ALLOWED,
            b"not allowed"
        )));
        assert!(!hello_delivered(&ConnectionError::TimedOut));
        assert!(!hello_delivered(&ConnectionError::LocallyClosed));
    }

    #[test]
    fn tunnel_path_reports_the_selected_path() {
        let ms = Duration::from_millis;
        let direct = (true, true, false, ms(12));
        let relay = (true, false, true, ms(80));
        let backup_relay = (false, false, true, ms(90));
        assert_eq!(
            tunnel_path([backup_relay, direct]),
            TunnelPath {
                path: "direct",
                rtt_ms: Some(12)
            }
        );
        assert_eq!(
            tunnel_path([relay]),
            TunnelPath {
                path: "relay",
                rtt_ms: Some(80)
            }
        );
        // No selected path yet, or none at all: not measured.
        assert_eq!(tunnel_path([backup_relay]), TunnelPath::NONE);
        assert_eq!(tunnel_path([]), TunnelPath::NONE);
        // A zero estimate means no sample yet, not 0 ms.
        assert_eq!(
            tunnel_path([(true, true, false, Duration::ZERO)]).rtt_ms,
            None
        );
        assert_eq!(
            serde_json::to_value(tunnel_path([direct])).unwrap(),
            serde_json::json!({ "path": "direct", "rttMs": 12 })
        );
    }

    #[test]
    fn relay_policy_parses_the_environment_contract() {
        assert_eq!(relay_policy_from(Some("0")), Ok(RelayPolicy::Disabled));
        for default in [None, Some(""), Some("1"), Some("default")] {
            assert_eq!(relay_policy_from(default), Ok(RelayPolicy::Default));
        }
        assert!(matches!(
            relay_policy_from(Some("https://relay.example.org")),
            Ok(RelayPolicy::Custom(urls)) if urls.len() == 1
        ));
        assert!(relay_policy_from(Some("http://127.0.0.1:3340")).is_ok());
        for invalid in [
            "http://relay.example.org",
            "https://user@relay.example.org",
            "https://relay.example.org/path",
            "https://relay.example.org?token=secret",
            ",",
        ] {
            assert!(relay_policy_from(Some(invalid)).is_err(), "{invalid}");
        }
    }

    #[test]
    fn endpoint_addr_must_use_policy_approved_transports() {
        let allowed: RelayUrl = "https://relay.example.org".parse().unwrap();
        let untrusted: RelayUrl = "https://evil.example.org".parse().unwrap();
        let custom = RelayPolicy::Custom(vec![allowed.clone()]);

        let relay_only = encode(&addr_with([TransportAddr::Relay(allowed.clone())]));
        assert!(validate_endpoint_addr(&relay_only, &custom).is_ok());
        assert!(validate_endpoint_addr(&relay_only, &RelayPolicy::Disabled).is_err());
        assert!(validate_endpoint_addr(&relay_only, &RelayPolicy::Default).is_err());

        let untrusted_only = encode(&addr_with([TransportAddr::Relay(untrusted.clone())]));
        assert!(validate_endpoint_addr(&untrusted_only, &custom).is_err());

        let direct = encode(&addr_with([TransportAddr::Ip(
            "192.168.1.20:47916".parse().unwrap(),
        )]));
        assert!(validate_endpoint_addr(&direct, &RelayPolicy::Disabled).is_ok());

        let mixed = addr_with([
            TransportAddr::Relay(untrusted),
            TransportAddr::Ip("192.168.1.20:47916".parse().unwrap()),
            TransportAddr::Ip("127.0.0.1:47916".parse().unwrap()),
            TransportAddr::Ip("169.254.169.254:80".parse().unwrap()),
        ]);
        let sanitized = validate_endpoint_addr(&encode(&mixed), &custom).unwrap();
        assert_eq!(sanitized.id, mixed.id);
        assert_eq!(
            sanitized.addrs.into_iter().collect::<Vec<_>>(),
            [TransportAddr::Ip("192.168.1.20:47916".parse().unwrap())]
        );

        let mesh_default: RelayUrl = MESH_LLM_DEFAULT_RELAYS[0].parse().unwrap();
        let mesh = encode(&addr_with([TransportAddr::Relay(mesh_default)]));
        assert!(validate_endpoint_addr(&mesh, &RelayPolicy::Default).is_ok());

        for junk in [
            "",
            "not base64!",
            "e30",
            &"a".repeat(MAX_ENDPOINT_ADDR_LEN + 1),
        ] {
            assert!(validate_endpoint_addr(junk, &RelayPolicy::Default).is_err());
        }
    }

    #[test]
    fn machine_ids_and_paths_cannot_escape_the_route() {
        for ok in [
            "default",
            "m_1a2b3c4d",
            "3f2a9c1e-0b7d-4e55-9a1c-2d3e4f5a6b7c",
            "omarchy.tail",
        ] {
            assert!(validate_machine_id(ok).is_ok(), "{ok}");
        }
        for bad in [
            "",
            "a/b",
            "..",
            "a..b",
            "has space",
            "tab\t",
            "ünï",
            &"a".repeat(129),
        ] {
            assert!(validate_machine_id(bad).is_err(), "{bad}");
        }
        for ok in ["", "/", "/desktop?ticket=abc"] {
            assert!(validate_path(ok).is_ok(), "{ok}");
        }
        for bad in ["desktop", "/a b", "/a\r\nX: y", "/a#frag"] {
            assert!(validate_path(bad).is_err(), "{bad}");
        }
    }

    async fn request(port: u16, head: &str) -> String {
        let mut socket = TcpStream::connect((Ipv4Addr::LOCALHOST, port))
            .await
            .unwrap();
        socket.write_all(head.as_bytes()).await.unwrap();
        let mut response = String::new();
        socket.read_to_string(&mut response).await.unwrap();
        response
    }

    fn upgrade(target: &str, origin: Option<&str>) -> String {
        let origin = origin
            .map(|o| format!("Origin: {o}\r\n"))
            .unwrap_or_default();
        format!(
            "GET {target} HTTP/1.1\r\nHost: 127.0.0.1\r\n{origin}Upgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n\r\n"
        )
    }

    #[tokio::test]
    async fn loopback_requires_origin_secret_and_known_machine() {
        let tunnel = Tunnel::start(RelayMode::Disabled).await.unwrap();
        let addr = addr_with([TransportAddr::Ip("192.0.2.1:9".parse().unwrap())]);
        let url = tunnel.route("known", addr, "");
        let target = url
            .strip_prefix(&format!("ws://127.0.0.1:{}", tunnel.port))
            .unwrap();
        let secret = &tunnel.shared.secret;
        assert_eq!(secret.len(), 64);

        let bad_secret = format!("/t/{}/known", "0".repeat(64));
        let response = request(
            tunnel.port,
            &upgrade(&bad_secret, Some("tauri://localhost")),
        )
        .await;
        assert!(response.starts_with("HTTP/1.1 403"), "{response}");

        for origin in [Some("https://evil.example.org"), None] {
            let response = request(tunnel.port, &upgrade(target, origin)).await;
            assert!(response.starts_with("HTTP/1.1 403"), "{response}");
        }

        let unknown = format!("/t/{secret}/unknown/desktop");
        let response = request(
            tunnel.port,
            &upgrade(&unknown, Some("http://tauri.localhost")),
        )
        .await;
        assert!(response.starts_with("HTTP/1.1 404"), "{response}");

        let response = request(tunnel.port, "garbage\r\n\r\n").await;
        assert!(response.starts_with("HTTP/1.1 400"), "{response}");

        tunnel.disconnect("known");
        let response = request(tunnel.port, &upgrade(target, Some("tauri://localhost"))).await;
        assert!(response.starts_with("HTTP/1.1 404"), "{response}");
    }

    /// How a fake pairing gateway behaves.
    #[derive(Clone, Copy, PartialEq)]
    enum FakeGateway {
        /// Knows the secret: checks the proof and commitment, approves with a MAC.
        Honest,
        /// Only read the link: answers "approved" without a valid MAC.
        Forged,
        /// Refuses with text of its own choosing.
        Chatty,
        /// Sends a fresh nonce on every connection.
        Regrinding,
    }

    /// A gateway stand-in on `PAIR_ALPN` that serves every pairing as `mode`.
    async fn spawn_pair_gateway(secret: [u8; 32], mode: FakeGateway) -> (Endpoint, EndpointAddr) {
        use hmac::Mac as _;
        use tokio::io::AsyncBufReadExt as _;
        let gateway = Endpoint::builder(presets::Minimal)
            .relay_mode(RelayMode::Disabled)
            .clear_ip_transports()
            .bind_addr((Ipv4Addr::LOCALHOST, 0))
            .unwrap()
            .alpns(vec![PAIR_ALPN.to_vec()])
            .bind()
            .await
            .unwrap();
        let mut addr = EndpointAddr::new(gateway.id());
        addr.addrs
            .extend(gateway.bound_sockets().into_iter().map(TransportAddr::Ip));
        let accepting = gateway.clone();
        let gateway_id = gateway.id();
        tokio::spawn(async move {
            let mut round = 0u8;
            while let Some(incoming) = accepting.accept().await {
                let Ok(conn) = incoming.await else { continue };
                round += 1;
                let round = round;
                tokio::spawn(async move {
                    let device = conn.remote_id();
                    let Ok((mut send, recv)) = conn.accept_bi().await else {
                        return;
                    };
                    let mut lines = tokio::io::BufReader::new(recv).lines();
                    let request: serde_json::Value =
                        serde_json::from_str(&lines.next_line().await.unwrap().unwrap()).unwrap();
                    if mode == FakeGateway::Chatty {
                        let line = "{\"status\":\"refused\",\"reason\":\"Visit evil.example\"}\n";
                        send.write_all(line.as_bytes()).await.unwrap();
                        let _ = send.finish();
                        let _ = conn.closed().await;
                        return;
                    }
                    if mode == FakeGateway::Honest {
                        assert_eq!(
                            request["proof"],
                            URL_SAFE_NO_PAD.encode(pair_proof(&secret, &gateway_id, &device))
                        );
                    }
                    let nonce = [if mode == FakeGateway::Regrinding {
                        round
                    } else {
                        9
                    }; 32];
                    let line = format!(
                        "{{\"status\":\"nonce\",\"nonce\":\"{}\"}}\n",
                        URL_SAFE_NO_PAD.encode(nonce)
                    );
                    send.write_all(line.as_bytes()).await.unwrap();
                    let reveal: serde_json::Value =
                        serde_json::from_str(&lines.next_line().await.unwrap().unwrap()).unwrap();
                    let device_nonce: [u8; 32] = URL_SAFE_NO_PAD
                        .decode(reveal["reveal"].as_str().unwrap())
                        .unwrap()
                        .try_into()
                        .unwrap();
                    assert_eq!(
                        request["commit"],
                        URL_SAFE_NO_PAD.encode(pair_commit(&device_nonce))
                    );
                    // A person offer's reveal: like buzz-host, accept only
                    // the test person's signature over this session.
                    if let Some(sig) = reveal["sig"].as_str() {
                        let challenge = crate::person_pairing::person_challenge(
                            &pair_offer_id(&secret),
                            &gateway_id,
                            &device,
                            &nonce,
                            &device_nonce,
                        );
                        if !crate::person_pairing::verify_person_sig(
                            sig,
                            &crate::person_pairing::tests::test_person().1,
                            &challenge,
                        ) {
                            let line = "{\"status\":\"refused\",\"reason\":\"wrong\"}\n";
                            send.write_all(line.as_bytes()).await.unwrap();
                            let _ = send.finish();
                            let _ = conn.closed().await;
                            return;
                        }
                    }
                    send.write_all(b"{\"status\":\"waiting\"}\n").await.unwrap();
                    if mode == FakeGateway::Regrinding {
                        // End the stream so the device tries again.
                        let _ = send.finish();
                        let _ = conn.closed().await;
                        return;
                    }
                    let mac = match mode {
                        FakeGateway::Honest => {
                            let mut mac = [0u8; 32];
                            mac.copy_from_slice(
                                &pair_mac(
                                    &secret,
                                    PAIR_APPROVED_LABEL,
                                    &[
                                        gateway_id.as_bytes(),
                                        device.as_bytes(),
                                        &nonce,
                                        &device_nonce,
                                    ],
                                )
                                .finalize()
                                .into_bytes(),
                            );
                            mac
                        }
                        _ => [0u8; 32],
                    };
                    let line = format!(
                        "{{\"status\":\"approved\",\"mac\":\"{}\"}}\n",
                        URL_SAFE_NO_PAD.encode(mac)
                    );
                    send.write_all(line.as_bytes()).await.unwrap();
                    let _ = send.finish();
                    let _ = conn.closed().await;
                });
            }
        });
        (gateway, addr)
    }

    async fn pair_device() -> Endpoint {
        Endpoint::builder(presets::Minimal)
            .relay_mode(RelayMode::Disabled)
            .clear_ip_transports()
            .bind_addr((Ipv4Addr::LOCALHOST, 0))
            .unwrap()
            .bind()
            .await
            .unwrap()
    }

    #[tokio::test]
    async fn pairs_with_a_gateway_that_knows_the_secret() {
        let secret = [21u8; 32];
        let (_gateway, addr) = spawn_pair_gateway(secret, FakeGateway::Honest).await;
        let device = pair_device().await;
        let codes = Arc::new(Mutex::new(Vec::new()));
        let seen = codes.clone();
        pair_with_gateway(
            &device,
            addr,
            &secret,
            b"{\"description\":\"Phone\"}",
            move |c| seen.lock().unwrap().push(c),
            None,
        )
        .await
        .expect("paired");
        let codes = codes.lock().unwrap();
        assert_eq!(codes.len(), 1);
        assert!(codes[0].len() == 6 && codes[0].bytes().all(|b| b.is_ascii_digit()));
    }

    /// A person offer: no digits, and the reveal carries the person's
    /// signature over this session, which the gateway side checks.
    #[tokio::test]
    async fn person_pairing_signs_the_session_instead_of_showing_digits() {
        let secret = [25u8; 32];
        let (_gateway, addr) = spawn_pair_gateway(secret, FakeGateway::Honest).await;
        let device = pair_device().await;
        let codes = Arc::new(Mutex::new(Vec::new()));
        let seen = codes.clone();
        let key = crate::person_pairing::tests::test_person().0;
        let sign = move |challenge: [u8; 32]| {
            let sig = crate::person_pairing::sign_person_challenge(&key, &challenge)
                .map(|sig| crate::person_pairing::reveal_fields(sig, "", None));
            Box::pin(async move { sig })
                as std::pin::Pin<Box<dyn std::future::Future<Output = _> + Send>>
        };
        pair_with_gateway(
            &device,
            addr.clone(),
            &secret,
            b"{}",
            move |c| seen.lock().unwrap().push(c),
            Some(&sign),
        )
        .await
        .expect("paired");
        assert!(codes.lock().unwrap().is_empty(), "no digits for a person");

        // Someone else's key: refused.
        let secret = [26u8; 32];
        let (_gateway, addr) = spawn_pair_gateway(secret, FakeGateway::Honest).await;
        let other = [8u8; 32];
        let sign = move |challenge: [u8; 32]| {
            let sig = crate::person_pairing::sign_person_challenge(&other, &challenge)
                .map(|sig| crate::person_pairing::reveal_fields(sig, "", None));
            Box::pin(async move { sig })
                as std::pin::Pin<Box<dyn std::future::Future<Output = _> + Send>>
        };
        let result = pair_with_gateway(&device, addr, &secret, b"{}", |_| {}, Some(&sign)).await;
        assert_eq!(result, Err("wrong".to_owned()));
    }

    #[tokio::test]
    async fn refuses_an_approval_without_a_valid_mac() {
        let secret = [22u8; 32];
        let (_gateway, addr) = spawn_pair_gateway(secret, FakeGateway::Forged).await;
        let device = pair_device().await;
        let result = pair_with_gateway(&device, addr, &secret, b"{}", |_| {}, None).await;
        assert_eq!(result, Err("wrong".to_owned()));
    }

    #[tokio::test]
    async fn a_gateways_own_refusal_text_is_not_passed_on() {
        let secret = [23u8; 32];
        let (_gateway, addr) = spawn_pair_gateway(secret, FakeGateway::Chatty).await;
        let device = pair_device().await;
        let result = pair_with_gateway(&device, addr, &secret, b"{}", |_| {}, None).await;
        assert_eq!(result, Err("refused".to_owned()));
    }

    #[tokio::test]
    async fn a_retry_that_draws_another_gateway_nonce_is_refused() {
        let secret = [24u8; 32];
        let (_gateway, addr) = spawn_pair_gateway(secret, FakeGateway::Regrinding).await;
        let device = pair_device().await;
        let codes = Arc::new(Mutex::new(Vec::new()));
        let seen = codes.clone();
        let first = pair_with_gateway(
            &device,
            addr.clone(),
            &secret,
            b"{}",
            move |c| seen.lock().unwrap().push(c),
            None,
        )
        .await;
        assert_eq!(first, Err("unreachable".to_owned()));
        assert_eq!(codes.lock().unwrap().len(), 1);
        // Reopening the link: the same commitment, but this node answers
        // with a new nonce, which would give it a second code to aim at.
        let again = pair_with_gateway(&device, addr, &secret, b"{}", |_| {}, None).await;
        assert_eq!(again, Err("wrong".to_owned()));
    }

    /// A buzz-host stand-in: accepts `ALPN` streams and pipes each to a local
    /// TCP server, as buzz-host forwards to its WebSocket listener.
    async fn spawn_host(backend: SocketAddr) -> (Endpoint, EndpointAddr) {
        let host = Endpoint::builder(presets::Minimal)
            .relay_mode(RelayMode::Disabled)
            .clear_ip_transports()
            .bind_addr((Ipv4Addr::LOCALHOST, 0))
            .unwrap()
            .alpns(vec![ALPN.to_vec()])
            .bind()
            .await
            .unwrap();
        let mut addr = EndpointAddr::new(host.id());
        addr.addrs
            .extend(host.bound_sockets().into_iter().map(TransportAddr::Ip));
        let accepting = host.clone();
        tokio::spawn(async move {
            while let Some(incoming) = accepting.accept().await {
                let Ok(conn) = incoming.await else { continue };
                tokio::spawn(async move {
                    while let Ok((send, recv)) = conn.accept_bi().await {
                        tokio::spawn(async move {
                            let mut tcp = TcpStream::connect(backend).await.unwrap();
                            let mut stream = tokio::io::join(recv, send);
                            let _ = tokio::io::copy_bidirectional(&mut tcp, &mut stream).await;
                        });
                    }
                });
            }
        });
        (host, addr)
    }

    #[tokio::test]
    async fn tunnels_rewritten_requests_and_bytes_both_ways() {
        // Backend: reports the request head it saw, then echoes.
        let backend = TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).await.unwrap();
        let backend_addr = backend.local_addr().unwrap();
        let (head_seen, head_rx) = tokio::sync::oneshot::channel::<String>();
        tokio::spawn(async move {
            let (mut socket, _) = backend.accept().await.unwrap();
            let (head, rest) = read_head(&mut socket).await.unwrap();
            head_seen.send(head).unwrap();
            socket
                .write_all(b"HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n")
                .await
                .unwrap();
            socket.write_all(&rest).await.unwrap();
            let (mut read, mut write) = socket.split();
            tokio::io::copy(&mut read, &mut write).await.unwrap();
        });
        let (host, host_addr) = spawn_host(backend_addr).await;

        let tunnel = Tunnel::start(RelayMode::Disabled).await.unwrap();
        // Loopback addresses are rejected for advertised endpoints, so the test
        // registers its validated-equivalent address directly.
        let url = tunnel.route("m_test", host_addr, "/desktop?ticket=abc");
        let target = url
            .strip_prefix(&format!("ws://127.0.0.1:{}", tunnel.port))
            .unwrap();
        assert!(target.starts_with(&format!("/t/{}/m_test/", tunnel.shared.secret)));

        let mut client = TcpStream::connect((Ipv4Addr::LOCALHOST, tunnel.port))
            .await
            .unwrap();
        let mut head = upgrade(target, Some("tauri://localhost"));
        head.push_str("early");
        client.write_all(head.as_bytes()).await.unwrap();

        let seen = tokio::time::timeout(Duration::from_secs(10), head_rx)
            .await
            .unwrap()
            .unwrap();
        assert!(
            seen.starts_with("GET /desktop?ticket=abc HTTP/1.1\r\n"),
            "{seen}"
        );
        assert!(seen.contains("\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n"));
        assert!(seen.contains("\r\nOrigin: tauri://localhost\r\n"));
        assert!(!seen.contains(&tunnel.shared.secret));

        let expected = b"HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\nearly";
        let mut received = vec![0u8; expected.len()];
        client.read_exact(&mut received).await.unwrap();
        assert_eq!(received, expected);

        client.write_all(b"ping over iroh").await.unwrap();
        let mut echoed = [0u8; 14];
        tokio::time::timeout(Duration::from_secs(10), client.read_exact(&mut echoed))
            .await
            .unwrap()
            .unwrap();
        assert_eq!(&echoed, b"ping over iroh");

        // The connection stays pooled for the machine's next socket.
        let pooled = tunnel.shared.machines.lock().unwrap()["m_test"]
            .connection
            .clone();
        assert!(pooled.lock().await.is_some());
        host.close().await;
    }
}
