use super::*;
use futures_util::{SinkExt as _, StreamExt as _};
use iroh::endpoint::presets;
use iroh::{Endpoint, TransportAddr};
use std::net::Ipv4Addr;
use std::sync::atomic::{AtomicUsize, Ordering};
use tokio::io::{AsyncReadExt as _, AsyncWriteExt as _};
use tokio::net::TcpListener;
use tokio_tungstenite::tungstenite::Message;

const RELAY: &str = "relay.example.org";

thread_local! {
    /// Relays [`routed`] treats as routed on this thread (`route_for_test`).
    pub(crate) static ROUTED_FOR_TEST: std::cell::RefCell<Vec<String>> = Default::default();
}

/// What the front door saw on one connection: TLS server name and head.
type Seen = (Option<String>, String);

/// A relay's TLS front door on loopback with a certificate for `RELAY` only.
/// Answers `GET /` with `200 ok` and a WebSocket upgrade with an echo.
async fn front_door() -> (
    SocketAddr,
    rustls::pki_types::CertificateDer<'static>,
    tokio::sync::mpsc::UnboundedReceiver<Seen>,
) {
    let certified = rcgen::generate_simple_self_signed(vec![RELAY.into()]).unwrap();
    let key = rustls::pki_types::PrivateKeyDer::Pkcs8(certified.signing_key.serialize_der().into());
    let root = certified.cert.der().clone();
    let server = rustls::ServerConfig::builder_with_provider(Arc::new(
        rustls::crypto::aws_lc_rs::default_provider(),
    ))
    .with_safe_default_protocol_versions()
    .unwrap()
    .with_no_client_auth()
    .with_single_cert(vec![root.clone()], key)
    .unwrap();
    let acceptor = tokio_rustls::TlsAcceptor::from(Arc::new(server));
    let listener = TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).await.unwrap();
    let addr = listener.local_addr().unwrap();
    let (seen, seen_rx) = tokio::sync::mpsc::unbounded_channel();
    tokio::spawn(async move {
        loop {
            let (tcp, _) = listener.accept().await.unwrap();
            let (acceptor, seen) = (acceptor.clone(), seen.clone());
            tokio::spawn(async move {
                // A client that refuses the certificate ends the handshake.
                let Ok(mut stream) = acceptor.accept(tcp).await else {
                    return;
                };
                let sni = stream.get_ref().1.server_name().map(str::to_owned);
                let mut head = Vec::new();
                while !head.ends_with(b"\r\n\r\n") {
                    head.push(stream.read_u8().await.unwrap());
                }
                let head = String::from_utf8(head).unwrap();
                let _ = seen.send((sni, head.clone()));
                let key = head.lines().find_map(|line| {
                    let (name, value) = line.split_once(':')?;
                    name.eq_ignore_ascii_case("sec-websocket-key")
                        .then(|| value.trim().to_owned())
                });
                let Some(key) = key else {
                    stream
                        .write_all(
                            b"HTTP/1.1 200 OK\r\nContent-Length: 2\r\nConnection: close\r\n\r\nok",
                        )
                        .await
                        .unwrap();
                    let _ = stream.shutdown().await;
                    return;
                };
                let accept = tungstenite::handshake::derive_accept_key(key.as_bytes());
                stream
                    .write_all(format!("HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: {accept}\r\n\r\n").as_bytes())
                    .await
                    .unwrap();
                let mut socket = WebSocketStream::from_raw_socket(
                    stream,
                    tungstenite::protocol::Role::Server,
                    None,
                )
                .await;
                while let Some(Ok(message)) = socket.next().await {
                    if message.is_text() && socket.send(message).await.is_err() {
                        break;
                    }
                }
            });
        }
    });
    (addr, root, seen_rx)
}

/// A buzz-host iroh gateway stand-in: accepts `GATEWAY_ALPN` and pipes each
/// stream, byte for byte, to `target`. Counts the streams it carried.
async fn gateway(target: SocketAddr) -> (Endpoint, EndpointAddr, Arc<AtomicUsize>) {
    let endpoint = Endpoint::builder(presets::Minimal)
        .relay_mode(RelayMode::Disabled)
        .clear_ip_transports()
        .bind_addr((Ipv4Addr::LOCALHOST, 0))
        .unwrap()
        .alpns(vec![iroh_tunnel::GATEWAY_ALPN.to_vec()])
        .bind()
        .await
        .unwrap();
    let mut addr = EndpointAddr::new(endpoint.id());
    addr.addrs
        .extend(endpoint.bound_sockets().into_iter().map(TransportAddr::Ip));
    let streams = Arc::new(AtomicUsize::new(0));
    let (accepting, counted) = (endpoint.clone(), streams.clone());
    tokio::spawn(async move {
        while let Some(incoming) = accepting.accept().await {
            let Ok(conn) = incoming.await else { continue };
            let counted = counted.clone();
            tokio::spawn(async move {
                while let Ok((send, recv)) = conn.accept_bi().await {
                    counted.fetch_add(1, Ordering::SeqCst);
                    tokio::spawn(async move {
                        let Ok(mut tcp) = TcpStream::connect(target).await else {
                            // The relay refused: end the stream, as a gateway does.
                            let mut send = send;
                            let _ = send.finish();
                            let _ = send.stopped().await;
                            drop(recv);
                            return;
                        };
                        let mut stream = tokio::io::join(recv, send);
                        let _ = tokio::io::copy_bidirectional(&mut tcp, &mut stream).await;
                    });
                }
            });
        }
    });
    (endpoint, addr, streams)
}

/// A plain server on `localhost`, standing in for the relay as DNS reaches
/// it: answers `GET /ws` with a WebSocket upgrade and anything else with
/// `dns`. Returns its port.
async fn dns_server() -> u16 {
    let server = TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).await.unwrap();
    let port = server.local_addr().unwrap().port();
    tokio::spawn(async move {
        loop {
            let (mut tcp, _) = server.accept().await.unwrap();
            tokio::spawn(async move {
                let mut head = Vec::new();
                while !head.ends_with(b"\r\n\r\n") {
                    let Ok(byte) = tcp.read_u8().await else {
                        return;
                    };
                    head.push(byte);
                }
                if head.starts_with(b"GET /ws ") {
                    let head = String::from_utf8(head).unwrap();
                    let key = head
                        .lines()
                        .find_map(|l| l.strip_prefix("Sec-WebSocket-Key: "))
                        .unwrap();
                    let accept = tungstenite::handshake::derive_accept_key(key.as_bytes());
                    let _ = tcp.write_all(format!("HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: {accept}\r\n\r\n").as_bytes()).await;
                    tokio::time::sleep(Duration::from_secs(1)).await;
                } else {
                    let _ = tcp
                        .write_all(
                            b"HTTP/1.1 200 OK\r\nContent-Length: 3\r\nConnection: close\r\n\r\ndns",
                        )
                        .await;
                }
            });
        }
    });
    port
}

/// Routes that dial with iroh relays off, as the gateway stand-in listens.
fn routes(port: u16) -> &'static Routes {
    Box::leak(Box::new(Routes::new(
        Some(RelayMode::Disabled),
        port,
        Duration::from_secs(2),
    )))
}

/// Registers a route the way `set` would, minus the advertised-address
/// policy, which rejects the stand-in's loopback address.
fn route(routes: &Routes, name: &str, addr: EndpointAddr) {
    let route = Route::Iroh {
        node_id: addr.id.to_string(),
        endpoint_addr: String::new(),
        alpn: None,
    };
    routes.hosts.lock().unwrap().insert(
        name.to_owned(),
        Arc::new(Host {
            route,
            addr,
            alpn: iroh_tunnel::GATEWAY_ALPN,
            launch_only: false,
            state: tokio::sync::Mutex::default(),
            hello: Arc::default(),
        }),
    );
}

fn http_client(
    routes: &'static Routes,
    root: &rustls::pki_types::CertificateDer<'static>,
) -> reqwest::Client {
    reqwest::Client::builder()
        .dns_resolver(Resolver(routes))
        .tls_certs_only([reqwest::Certificate::from_der(root).unwrap()])
        .timeout(Duration::from_secs(10))
        .build()
        .unwrap()
}

fn connector(root: &rustls::pki_types::CertificateDer<'static>) -> Connector {
    let mut roots = rustls::RootCertStore::empty();
    roots.add(root.clone()).unwrap();
    Connector::Rustls(Arc::new(
        rustls::ClientConfig::builder_with_provider(Arc::new(
            rustls::crypto::aws_lc_rs::default_provider(),
        ))
        .with_safe_default_protocol_versions()
        .unwrap()
        .with_root_certificates(roots)
        .with_no_client_auth(),
    ))
}

#[tokio::test]
async fn a_routed_host_goes_through_the_gateway_with_its_own_name() {
    let (door, root, mut seen) = front_door().await;
    let (gateway, gateway_addr, streams) = gateway(door).await;
    let routes = routes(ROUTED_PORT);
    route(routes, RELAY, gateway_addr);

    // HTTP: the example name has no route to this test's front door except
    // through the gateway.
    let response = http_client(routes, &root)
        .get(format!("https://{RELAY}/"))
        .send()
        .await
        .unwrap();
    assert_eq!(response.text().await.unwrap(), "ok");
    let (sni, head) = seen.recv().await.unwrap();
    assert_eq!(sni.as_deref(), Some(RELAY));
    assert!(head.contains(&format!("\r\nhost: {RELAY}\r\n")), "{head}");
    assert_eq!(
        routes.path(&format!("https://{RELAY}")).await,
        ConnectionPath {
            routed: true,
            last: Some(LinkPath::Iroh),
            waiting_approval: false,
        }
    );

    // WebSocket: same name, same certificate check, over the pooled connection.
    let (mut socket, _) = routes
        .websocket(
            format!("wss://{RELAY}/").into_client_request().unwrap(),
            None,
            false,
            Some(connector(&root)),
        )
        .await
        .unwrap();
    let (sni, head) = seen.recv().await.unwrap();
    assert_eq!(sni.as_deref(), Some(RELAY));
    assert!(head.contains(&format!("\r\nHost: {RELAY}\r\n")), "{head}");
    socket.send(Message::text("over iroh")).await.unwrap();
    assert_eq!(
        socket.next().await.unwrap().unwrap(),
        Message::text("over iroh")
    );
    assert_eq!(streams.load(Ordering::SeqCst), 2);
    gateway.close().await;
}

#[tokio::test]
async fn the_certificate_is_still_checked_against_the_name() {
    // The gateway reaches a front door whose certificate is for another name.
    let (door, root, mut seen) = front_door().await;
    let (gateway, gateway_addr, streams) = gateway(door).await;
    let routes = routes(ROUTED_PORT);
    let other = "other.example.org";
    route(routes, other, gateway_addr);

    let refused = http_client(routes, &root)
        .get(format!("https://{other}/"))
        .send()
        .await;
    assert!(refused.is_err());
    let refused = routes
        .websocket(
            format!("wss://{other}/").into_client_request().unwrap(),
            None,
            false,
            Some(connector(&root)),
        )
        .await;
    assert!(refused.is_err());
    // Both went through the tunnel and stopped at TLS, before any request.
    assert!(streams.load(Ordering::SeqCst) >= 2);
    assert!(seen.try_recv().is_err());
    gateway.close().await;
}

#[tokio::test]
async fn an_unreachable_gateway_falls_back_to_dns() {
    // A gateway that is gone: its address no longer answers.
    let (door, ..) = front_door().await;
    let (gone, gone_addr, _) = gateway(door).await;
    gone.close().await;
    // A plain server on `localhost`, on the port the routes cover.
    let port = dns_server().await;
    let routes = routes(port);
    route(routes, "localhost", gone_addr);

    let (_socket, response) = routes
        .websocket(
            format!("ws://localhost:{port}/ws")
                .into_client_request()
                .unwrap(),
            None,
            false,
            None,
        )
        .await
        .unwrap();
    assert_eq!(response.status(), 101);

    // The failed dial is remembered: HTTP goes straight to DNS.
    let started = Instant::now();
    let body = reqwest::Client::builder()
        .dns_resolver(Resolver(routes))
        .build()
        .unwrap()
        .get(format!("http://localhost:{port}/"))
        .send()
        .await
        .unwrap()
        .text()
        .await
        .unwrap();
    assert_eq!(body, "dns");
    assert!(started.elapsed() < Duration::from_secs(1));
}

#[tokio::test]
async fn a_stalled_dial_still_falls_back_within_the_dial_timeout() {
    let port = dns_server().await;
    // A gateway address that swallows every packet: a dial to it hangs until
    // it times out.
    let black_hole = std::net::UdpSocket::bind((Ipv4Addr::LOCALHOST, 0)).unwrap();
    let mut addr = EndpointAddr::new(iroh::SecretKey::generate().public());
    addr.addrs
        .insert(TransportAddr::Ip(black_hole.local_addr().unwrap()));
    let routes = routes(port);
    route(routes, "localhost", addr.clone());
    let host = routes.hosts.lock().unwrap()["localhost"].clone();
    let tunnel = RawTunnel::start(
        routes.endpoint().await.unwrap(),
        addr,
        iroh_tunnel::GATEWAY_ALPN,
        routes.dial_timeout,
    )
    .await
    .unwrap();
    let local = tunnel.local_addr();
    host.state.lock().await.tunnel = Some(Arc::new(tunnel));

    // A client already holding the port starts a dial, which holds the
    // pooled connection while it hangs.
    let mut stray = TcpStream::connect(local).await.unwrap();
    stray.write_all(b"x").await.unwrap();
    tokio::time::sleep(Duration::from_millis(200)).await;

    // Connections to the host neither queue behind that dial nor wait for it
    // past the dial timeout (2 s here): each falls back to DNS.
    let started = Instant::now();
    let (first, second) = tokio::join!(
        routes.tunnel("localhost", port, Use::Request),
        routes.tunnel("localhost", port, Use::Request)
    );
    assert_eq!((first, second), (None, None));
    let elapsed = started.elapsed();
    assert!(elapsed < Duration::from_secs(4), "{elapsed:?}");
    drop(black_hole);
}

#[tokio::test]
async fn a_gateway_that_cannot_reach_the_relay_falls_back_to_dns() {
    // Bound first, so the refusing port below can't be the same one.
    let port = dns_server().await;
    let (_, root, _) = front_door().await;
    // The gateway answers, but what it forwards to refuses connections.
    let refused = TcpListener::bind((Ipv4Addr::LOCALHOST, 0))
        .await
        .unwrap()
        .local_addr()
        .unwrap();
    let (gateway, gateway_addr, streams) = gateway(refused).await;

    // HTTP (on the routed port, which a URL can only name by default): the
    // connection that went through the gateway fails, and the host is backed
    // off, so the next one goes through DNS.
    let http = routes(ROUTED_PORT);
    route(http, RELAY, gateway_addr.clone());
    assert!(http_client(http, &root)
        .get(format!("https://{RELAY}/"))
        .send()
        .await
        .is_err());
    assert_eq!(streams.load(Ordering::SeqCst), 1);
    // The failed stream shows at once, before a connection notices it.
    assert_eq!(
        http.path(&format!("https://{RELAY}")).await.last,
        Some(LinkPath::Dns)
    );
    assert_eq!(http.tunnel(RELAY, ROUTED_PORT, Use::Request).await, None);
    assert_eq!(streams.load(Ordering::SeqCst), 1);
    // The UI sees the fallback, not just the saved route.
    assert_eq!(
        http.path(&format!("wss://{RELAY}/")).await,
        ConnectionPath {
            routed: true,
            last: Some(LinkPath::Dns),
            waiting_approval: false,
        }
    );

    // WebSocket: the same, falling back to the DNS server.
    let ws = routes(port);
    route(ws, "localhost", gateway_addr);
    let connect = || {
        ws.live_websocket(
            format!("ws://localhost:{port}/ws")
                .into_client_request()
                .unwrap(),
            None,
            false,
            None,
        )
    };
    assert!(connect().await.is_err());
    assert_eq!(streams.load(Ordering::SeqCst), 2);
    let (_socket, response, _live) = connect().await.unwrap();
    assert_eq!(response.status(), 101);
    assert_eq!(streams.load(Ordering::SeqCst), 2);
    assert_eq!(ws.path("https://localhost").await.last, Some(LinkPath::Dns));
    gateway.close().await;
}

/// A gateway that reaches the `dns_server` on `localhost:<port>`, and routes
/// for `localhost` on that port through it.
async fn routed_localhost() -> (u16, &'static Routes, Endpoint) {
    let port = dns_server().await;
    let (gateway, gateway_addr, _) = gateway((Ipv4Addr::LOCALHOST, port).into()).await;
    let routes = routes(port);
    route(routes, "localhost", gateway_addr);
    (port, routes, gateway)
}

/// An open live socket to `localhost:<port>` and its count; the count lasts
/// as long as the handle.
async fn live_socket(routes: &Routes, port: u16) -> (impl Sized, LiveSocket) {
    let (socket, response, live) = routes
        .live_websocket(
            format!("ws://localhost:{port}/ws")
                .into_client_request()
                .unwrap(),
            None,
            false,
            None,
        )
        .await
        .unwrap();
    assert_eq!(response.status(), 101);
    (socket, live)
}

async fn last(routes: &Routes) -> Option<LinkPath> {
    routes.path("https://localhost").await.last
}

#[tokio::test]
async fn a_live_socket_on_dns_is_reported_over_a_later_tunnelled_request() {
    let (port, routes, gateway) = routed_localhost().await;
    let host = routes.hosts.lock().unwrap()["localhost"].clone();
    // The gateway was down at launch: the host is backed off, so the live
    // socket connects through DNS and stays there.
    host.state.lock().await.retry_at = Some(Instant::now() + RETRY_AFTER);
    let on_dns = live_socket(routes, port).await;
    // The back-off ends and an HTTP request tunnels.
    host.state.lock().await.retry_at = None;
    assert!(routes
        .tunnel("localhost", port, Use::Request)
        .await
        .is_some());
    assert_eq!(host.state.lock().await.request, Some(LinkPath::Iroh));
    // Realtime is still on the public internet, and the UI says so.
    assert_eq!(last(routes).await, Some(LinkPath::Dns));

    // A second live socket over iroh doesn't hide the one still on DNS.
    let on_iroh = live_socket(routes, port).await;
    assert_eq!(last(routes).await, Some(LinkPath::Dns));
    // Once the DNS one ends, every open one is on iroh; the iroh one's
    // count survives the other ending.
    drop(on_dns);
    assert_eq!(last(routes).await, Some(LinkPath::Iroh));
    assert_eq!(
        routes.live.lock().unwrap()["localhost"],
        Live { iroh: 1, dns: 0 }
    );
    drop(on_iroh);
    assert!(routes.live.lock().unwrap().is_empty());
    gateway.close().await;
}

#[tokio::test]
async fn one_failed_request_does_not_hide_a_live_socket_on_iroh() {
    let (port, routes, gateway) = routed_localhost().await;
    let live = live_socket(routes, port).await;
    // An HTTP stream through the tunnel fails: the host backs off, and the
    // next request goes through DNS.
    routes.failed("localhost", "stream ended").await;
    assert_eq!(routes.tunnel("localhost", port, Use::Request).await, None);
    // The live socket is still on iroh, and the UI says so.
    assert_eq!(last(routes).await, Some(LinkPath::Iroh));
    // Once it ends, the requests' way is reported.
    drop(live);
    assert_eq!(last(routes).await, Some(LinkPath::Dns));
    gateway.close().await;
}

#[tokio::test]
async fn a_live_socket_stops_counting_when_it_drops() {
    let (port, routes, gateway) = routed_localhost().await;
    let first = live_socket(routes, port).await;
    let second = live_socket(routes, port).await;
    assert_eq!(last(routes).await, Some(LinkPath::Iroh));
    // One of two ending leaves the other counted.
    drop(first);
    assert_eq!(last(routes).await, Some(LinkPath::Iroh));
    // With none open and no other connection, there's nothing to report:
    // no "Private link" without a live socket.
    drop(second);
    assert_eq!(last(routes).await, None);
    assert!(routes.live.lock().unwrap().is_empty());
    gateway.close().await;
}

#[tokio::test]
async fn a_connect_that_is_cancelled_times_out_or_fails_counts_nothing() {
    // A relay that accepts the connection and never answers the upgrade,
    // reached through the gateway.
    let stalled = TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).await.unwrap();
    let port = stalled.local_addr().unwrap().port();
    tokio::spawn(async move {
        let mut held = Vec::new();
        while let Ok((tcp, _)) = stalled.accept().await {
            held.push(tcp);
        }
    });
    let (gateway, gateway_addr, streams) = gateway((Ipv4Addr::LOCALHOST, port).into()).await;
    let routes = routes(port);
    route(routes, "localhost", gateway_addr);
    let connect = || {
        routes.live_websocket(
            format!("ws://localhost:{port}/ws")
                .into_client_request()
                .unwrap(),
            None,
            false,
            None,
        )
    };

    // Timed out, as the socket's 30 s limit does.
    assert!(tokio::time::timeout(Duration::from_secs(2), connect())
        .await
        .is_err());
    // Cancelled, as the socket's `select!` on its stop token does.
    let stop = tokio_util::sync::CancellationToken::new();
    let cancel = stop.clone();
    tokio::spawn(async move {
        tokio::time::sleep(Duration::from_secs(1)).await;
        cancel.cancel();
    });
    tokio::select! {
        _ = stop.cancelled() => {}
        _ = connect() => panic!("the stalled relay answered"),
    }
    // They went through the tunnel, and neither left a count.
    assert!(streams.load(Ordering::SeqCst) >= 1);
    assert!(routes.live.lock().unwrap().is_empty());
    assert_eq!(last(routes).await, None);

    // Refused: the plain server answers anything but `/ws` with `200`.
    let dns_port = dns_server().await;
    let dns = Box::leak(Box::new(Routes::new(
        Some(RelayMode::Disabled),
        dns_port,
        Duration::from_secs(2),
    )));
    route(
        dns,
        "localhost",
        routes.hosts.lock().unwrap()["localhost"].addr.clone(),
    );
    dns.hosts.lock().unwrap()["localhost"]
        .state
        .lock()
        .await
        .retry_at = Some(Instant::now() + RETRY_AFTER);
    assert!(dns
        .live_websocket(
            format!("ws://localhost:{dns_port}/refused")
                .into_client_request()
                .unwrap(),
            None,
            false,
            None,
        )
        .await
        .is_err());
    assert!(dns.live.lock().unwrap().is_empty());
    gateway.close().await;
}

#[tokio::test]
async fn a_live_socket_on_another_port_is_not_counted() {
    let (_, routes, gateway) = routed_localhost().await;
    // Same name, another port: not the routed origin, so it goes through DNS
    // and doesn't count toward the route's path.
    let other = dns_server().await;
    let (_socket, response, live) = routes
        .live_websocket(
            format!("ws://localhost:{other}/ws")
                .into_client_request()
                .unwrap(),
            None,
            false,
            None,
        )
        .await
        .unwrap();
    assert_eq!(response.status(), 101);
    assert!(routes.live.lock().unwrap().is_empty());
    assert_eq!(last(routes).await, None);
    drop(live);
    gateway.close().await;
}

#[test]
fn only_saved_communities_can_be_routed() {
    let saved = vec![
        "https://relay.example.org".to_owned(),
        "wss://other.example.org/".to_owned(),
    ];
    for origin in [
        "https://relay.example.org",
        "wss://Relay.Example.org/",
        "https://other.example.org",
    ] {
        assert!(saved_community(origin, &saved).is_ok(), "{origin}");
    }
    for origin in [
        "https://api.github.com",
        "https://example.org",
        "https://relay.example.org.evil.test",
        "not a url",
    ] {
        assert!(saved_community(origin, &saved).is_err(), "{origin}");
    }
    assert!(saved_community("https://relay.example.org", &[]).is_err());
}

#[tokio::test]
async fn hosts_without_a_route_never_touch_iroh() {
    let server = TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).await.unwrap();
    let port = server.local_addr().unwrap().port();
    tokio::spawn(async move {
        loop {
            let (mut tcp, _) = server.accept().await.unwrap();
            let _ = tcp
                .write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 2\r\nConnection: close\r\n\r\nok")
                .await;
        }
    });
    let routes = routes(port);
    let addr = EndpointAddr::new(iroh::SecretKey::generate().public());
    route(routes, RELAY, addr);

    let body = reqwest::Client::builder()
        .dns_resolver(Resolver(routes))
        .build()
        .unwrap()
        .get(format!("http://localhost:{port}/"))
        .send()
        .await
        .unwrap()
        .text()
        .await
        .unwrap();
    assert_eq!(body, "ok");
    assert_eq!(
        routes.resolve("localhost").await.unwrap(),
        tokio::net::lookup_host(("localhost", 0))
            .await
            .unwrap()
            .collect::<Vec<_>>()
    );
    assert_eq!(routes.tunnel("localhost", port, Use::Request).await, None);
    // Nothing started an iroh endpoint.
    assert!(routes.endpoint.get().is_none());
    // Routed but never used; and a host without a route.
    let unused = ConnectionPath {
        routed: true,
        last: None,
        waiting_approval: false,
    };
    assert_eq!(routes.path(&format!("https://{RELAY}")).await, unused);
    let unrouted = ConnectionPath {
        routed: false,
        last: None,
        waiting_approval: false,
    };
    assert_eq!(routes.path("https://other.example.org").await, unrouted);
    // Addresses no route can cover have none, rather than an error.
    for address in [
        "not a url",
        &format!("https://{RELAY}:8443"),
        &format!("ws://{RELAY}"),
        "wss://127.0.0.1",
        &format!("https://{RELAY}/path"),
    ] {
        assert_eq!(routes.path(address).await, unrouted, "{address}");
    }
}

#[test]
fn routes_are_validated_and_saved() {
    let encode = |addr: &EndpointAddr| {
        use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine as _};
        URL_SAFE_NO_PAD.encode(serde_json::to_vec(addr).unwrap())
    };
    let mut addr = EndpointAddr::new(iroh::SecretKey::generate().public());
    addr.addrs
        .insert(TransportAddr::Ip("203.0.113.7:4433".parse().unwrap()));
    let encoded = encode(&addr);
    let directory = tempfile::tempdir().unwrap();
    let file = directory.path().join(FILE);

    let saved = Routes::new(None, ROUTED_PORT, DIAL_TIMEOUT);
    saved.read(file.clone());
    let route = saved
        .set("https://Relay.Example.org/", Some(&encoded), None)
        .unwrap()
        .unwrap();
    assert_eq!(
        serde_json::to_value(&route).unwrap(),
        serde_json::json!({ "type": "iroh", "nodeId": addr.id.to_string(), "endpointAddr": encoded })
    );
    // The same host, whichever form of the origin names it.
    assert_eq!(
        saved.get("wss://relay.example.org").unwrap(),
        Some(route.clone())
    );

    let reloaded = Routes::new(None, ROUTED_PORT, DIAL_TIMEOUT);
    reloaded.read(file.clone());
    assert_eq!(
        reloaded.get("https://relay.example.org").unwrap(),
        Some(route)
    );

    for origin in [
        "http://relay.example.org",
        "https://relay.example.org:8443",
        "https://203.0.113.7",
        "https://relay.example.org/path",
        "https://user@relay.example.org",
        "not a url",
    ] {
        assert!(saved.set(origin, Some(&encoded), None).is_err(), "{origin}");
    }
    for junk in ["", "e30", "not base64!"] {
        assert!(saved
            .set("https://relay.example.org", Some(junk), None)
            .is_err());
    }
    assert!(saved
        .set("https://relay.example.org", Some(&encoded), Some("h2"))
        .is_err());
    // A loopback-only address isn't dialable from another machine's invite.
    let mut local = EndpointAddr::new(addr.id);
    local
        .addrs
        .insert(TransportAddr::Ip("127.0.0.1:4433".parse().unwrap()));
    assert!(saved
        .set("https://relay.example.org", Some(&encode(&local)), None)
        .is_err());

    assert_eq!(
        saved.set("https://relay.example.org", None, None).unwrap(),
        None
    );
    let reloaded = Routes::new(None, ROUTED_PORT, DIAL_TIMEOUT);
    reloaded.read(file);
    assert_eq!(reloaded.get("https://relay.example.org").unwrap(), None);
}

#[test]
fn launch_routes_apply_for_this_run_without_being_saved() {
    use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine as _};
    let mut addr = EndpointAddr::new(iroh::SecretKey::generate().public());
    addr.addrs
        .insert(TransportAddr::Ip("203.0.113.7:4433".parse().unwrap()));
    let encoded = URL_SAFE_NO_PAD.encode(serde_json::to_vec(&addr).unwrap());
    let directory = tempfile::tempdir().unwrap();
    let file = directory.path().join(FILE);
    let routes = Routes::new(None, ROUTED_PORT, DIAL_TIMEOUT);
    routes.read(file.clone());
    routes.launch_routes(&format!(
        " Relay.Example.org={encoded}@buzz-host/ws/1 , bad entry, other.example.org=e30"
    ));
    assert_eq!(
        routes.get("https://relay.example.org").unwrap(),
        Some(Route::Iroh {
            node_id: addr.id.to_string(),
            endpoint_addr: encoded,
            alpn: Some("buzz-host/ws/1".into()),
        })
    );
    assert_eq!(routes.get("https://other.example.org").unwrap(), None);
    // Saving another route doesn't persist the launch-time one.
    routes.set("https://third.example.org", None, None).unwrap();
    let reloaded = Routes::new(None, ROUTED_PORT, DIAL_TIMEOUT);
    reloaded.read(file);
    assert_eq!(reloaded.get("https://relay.example.org").unwrap(), None);
}

#[test]
fn routed_is_by_host_name_only() {
    let routes = routes(ROUTED_PORT);
    route(
        routes,
        RELAY,
        EndpointAddr::new(iroh::SecretKey::generate().public()),
    );
    for relay in [
        "wss://relay.example.org",
        "wss://Relay.Example.Org./",
        "https://relay.example.org",
        "wss://relay.example.org:8447/_buzz-host",
    ] {
        assert!(routes.routed(relay), "{relay}");
    }
    for relay in ["wss://other.example.org", "wss://127.0.0.1", "not a url"] {
        assert!(!routes.routed(relay), "{relay}");
    }
}

/// A gateway that refuses every node id, as buzz-host's does for a device
/// its owner hasn't approved: it closes the connection with code 3.
async fn refusing_gateway() -> (Endpoint, EndpointAddr) {
    let endpoint = Endpoint::builder(presets::Minimal)
        .relay_mode(RelayMode::Disabled)
        .clear_ip_transports()
        .bind_addr((Ipv4Addr::LOCALHOST, 0))
        .unwrap()
        .alpns(vec![iroh_tunnel::GATEWAY_ALPN.to_vec()])
        .bind()
        .await
        .unwrap();
    let mut addr = EndpointAddr::new(endpoint.id());
    addr.addrs
        .extend(endpoint.bound_sockets().into_iter().map(TransportAddr::Ip));
    let accepting = endpoint.clone();
    tokio::spawn(async move {
        while let Some(incoming) = accepting.accept().await {
            if let Ok(conn) = incoming.await {
                conn.close(iroh_tunnel::GATEWAY_NOT_ALLOWED.into(), b"not allowed");
            }
        }
    });
    (endpoint, addr)
}

#[tokio::test]
async fn a_gateway_that_refuses_this_device_reports_waiting_for_approval() {
    let (_gateway, gateway_addr) = refusing_gateway().await;
    let port = dns_server().await;
    let routes = routes(port);
    route(routes, "localhost", gateway_addr);
    assert!(
        !routes
            .path(&format!("https://localhost:{port}"))
            .await
            .waiting_approval
    );

    // The connection falls back to DNS, as for any gateway failure.
    let body = reqwest::Client::builder()
        .dns_resolver(Resolver(routes))
        .build()
        .unwrap()
        .get(format!("http://localhost:{port}/"))
        .send()
        .await
        .unwrap()
        .text()
        .await
        .unwrap();
    assert_eq!(body, "dns");

    // ...and the route reports why: this device isn't approved yet.
    let host = routes
        .hosts
        .lock()
        .unwrap()
        .get("localhost")
        .cloned()
        .unwrap();
    let deadline = Instant::now() + Duration::from_secs(5);
    loop {
        let refused = host
            .state
            .lock()
            .await
            .tunnel
            .as_ref()
            .is_some_and(|t| t.refused());
        if refused {
            break;
        }
        assert!(Instant::now() < deadline, "never saw the refusal");
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
}

#[test]
fn the_device_key_is_created_once_and_kept() {
    let dir = std::env::temp_dir().join(format!(
        "buzz-relay-route-key-{}-{}",
        std::process::id(),
        Instant::now().elapsed().as_nanos()
    ));
    let _ = std::fs::remove_dir_all(&dir);
    let file = dir.join(KEY_FILE);

    let first = Routes::new(Some(RelayMode::Disabled), 443, DIAL_TIMEOUT);
    *first.key_file.lock().unwrap() = Some(file.clone());
    let id = first.device_key().expect("created").public();
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt as _;
        let mode = std::fs::metadata(&file).unwrap().permissions().mode();
        assert_eq!(mode & 0o077, 0, "the key is private");
    }
    // A later launch (a new Routes) gets the same node id.
    let second = Routes::new(Some(RelayMode::Disabled), 443, DIAL_TIMEOUT);
    *second.key_file.lock().unwrap() = Some(file.clone());
    assert_eq!(second.device_key().unwrap().public(), id);
    // Without a key file (before `load`) there is none yet, and that isn't
    // cached: once the path is set, the next use loads it.
    let early = Routes::new(None, 443, DIAL_TIMEOUT);
    assert!(early.device_key().is_none());
    *early.key_file.lock().unwrap() = Some(file.clone());
    assert_eq!(early.device_key().unwrap().public(), id);
    // A group/other-readable key is made private before it is used.
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt as _;
        std::fs::set_permissions(&file, std::fs::Permissions::from_mode(0o644)).unwrap();
        assert_eq!(
            iroh_tunnel::load_or_create_device_key(&file)
                .unwrap()
                .public(),
            id
        );
        let mode = std::fs::metadata(&file).unwrap().permissions().mode();
        assert_eq!(mode & 0o777, 0o600);
    }
    // A damaged key is moved aside (kept) and a new one is made.
    std::fs::write(&file, b"short").unwrap();
    let fresh = iroh_tunnel::load_or_create_device_key(&file)
        .unwrap()
        .public();
    assert_ne!(fresh, id);
    assert_eq!(std::fs::read(&file).unwrap().len(), 32);
    let kept: Vec<_> = std::fs::read_dir(&dir)
        .unwrap()
        .filter_map(|e| e.ok())
        .filter(|e| {
            e.file_name()
                .to_string_lossy()
                .starts_with(&format!("{KEY_FILE}.corrupt-"))
        })
        .collect();
    assert_eq!(kept.len(), 1);
    assert_eq!(std::fs::read(kept[0].path()).unwrap(), b"short");
    let _ = std::fs::remove_dir_all(&dir);
}

#[tokio::test]
async fn an_unloadable_key_still_reports_the_id_the_endpoint_uses() {
    let dir = std::env::temp_dir().join(format!("buzz-relay-route-badkey-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    // A directory where the key file should be: reading it fails every time.
    std::fs::create_dir_all(dir.join(KEY_FILE)).unwrap();
    let routes = routes(443);
    *routes.key_file.lock().unwrap() = Some(dir.join(KEY_FILE));
    assert!(routes.device_key().is_none());
    let endpoint = routes.endpoint().await.unwrap();
    assert_eq!(routes.device_key().map(|k| k.public()), Some(endpoint.id()));
    endpoint.close().await;
    let _ = std::fs::remove_dir_all(&dir);
}

#[tokio::test]
async fn the_endpoint_uses_the_device_key() {
    let dir = std::env::temp_dir().join(format!("buzz-relay-route-ep-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    let routes = routes(443);
    *routes.key_file.lock().unwrap() = Some(dir.join(KEY_FILE));
    let endpoint = routes.endpoint().await.unwrap();
    assert_eq!(endpoint.id(), routes.device_key().unwrap().public());
    endpoint.close().await;
    let _ = std::fs::remove_dir_all(&dir);
}

/// A gateway that refuses every node id on GATEWAY_ALPN and, when
/// `hellos` is set, reads hellos on HELLO_ALPN (an older one doesn't).
async fn hello_gateway(
    hellos: bool,
) -> (
    EndpointAddr,
    tokio::sync::mpsc::UnboundedReceiver<(iroh::EndpointId, Vec<u8>)>,
) {
    let mut alpns = vec![iroh_tunnel::GATEWAY_ALPN.to_vec()];
    if hellos {
        alpns.push(iroh_tunnel::HELLO_ALPN.to_vec());
    }
    let endpoint = Endpoint::builder(presets::Minimal)
        .relay_mode(RelayMode::Disabled)
        .clear_ip_transports()
        .bind_addr((Ipv4Addr::LOCALHOST, 0))
        .unwrap()
        .alpns(alpns)
        .bind()
        .await
        .unwrap();
    let mut gateway_addr = EndpointAddr::new(endpoint.id());
    gateway_addr
        .addrs
        .extend(endpoint.bound_sockets().into_iter().map(TransportAddr::Ip));
    let (tx, rx) = tokio::sync::mpsc::unbounded_channel::<(iroh::EndpointId, Vec<u8>)>();
    tokio::spawn(async move {
        while let Some(incoming) = endpoint.accept().await {
            let Ok(conn) = incoming.await else { continue };
            if conn.alpn() == iroh_tunnel::HELLO_ALPN {
                let mut recv = conn.accept_uni().await.unwrap();
                let body = recv.read_to_end(1024).await.unwrap();
                let _ = tx.send((conn.remote_id(), body));
                // buzz-host's close once it has read a hello.
                conn.close(0u32.into(), b"thanks");
                continue;
            }
            conn.close(iroh_tunnel::GATEWAY_NOT_ALLOWED.into(), b"not allowed");
        }
    });
    (gateway_addr, rx)
}

async fn get_through(routes: &'static Routes, port: u16) {
    let _ = reqwest::Client::builder()
        .dns_resolver(Resolver(routes))
        .build()
        .unwrap()
        .get(format!("http://localhost:{port}/"))
        .send()
        .await;
}

fn localhost(routes: &Routes) -> Arc<Host> {
    routes.hosts.lock().unwrap()["localhost"].clone()
}

fn host_hello(routes: &Routes) -> Arc<Mutex<HelloState>> {
    localhost(routes).hello.clone()
}

#[tokio::test]
async fn a_refused_device_tells_the_gateway_what_it_is() {
    let (gateway_addr, mut rx) = hello_gateway(true).await;
    let port = dns_server().await;
    let routes = routes(port);
    *routes.app_version.lock().unwrap() = Some("1.2.3".into());
    route(routes, "localhost", gateway_addr);
    get_through(routes, port).await;
    let (from, body) = tokio::time::timeout(Duration::from_secs(5), rx.recv())
        .await
        .expect("no hello")
        .unwrap();
    assert_eq!(from, routes.endpoint().await.unwrap().id());
    let hello: serde_json::Value = serde_json::from_slice(&body).unwrap();
    assert_eq!(
        hello,
        serde_json::json!({
            "description": format!("{} — {}", device_kind(), os_label()),
            "app": "1.2.3",
        })
    );
    // Delivered: not sent again on the next try, even after the back-off.
    let state = host_hello(routes);
    tokio::time::timeout(Duration::from_secs(5), async {
        while !state.lock().unwrap().delivered {
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
    })
    .await
    .expect("hello marked delivered");
    // A back-off (the refusal, say) marks it for resending, but not sooner
    // than HELLO_RESEND_AFTER after the delivered one.
    let host = localhost(routes);
    routes.back_off(&host, "localhost", "refused").await;
    assert!(!state.lock().unwrap().delivered);
    host.state.lock().await.retry_at = None;
    get_through(routes, port).await;
    tokio::time::sleep(Duration::from_millis(300)).await;
    assert!(rx.try_recv().is_err(), "resent too soon");
    // Once that wait is over, it is said again.
    state.lock().unwrap().next_at = None;
    routes.back_off(&host, "localhost", "refused").await;
    host.state.lock().await.retry_at = None;
    get_through(routes, port).await;
    tokio::time::timeout(Duration::from_secs(5), rx.recv())
        .await
        .expect("hello sent again after a back-off")
        .unwrap();
}

#[tokio::test]
async fn a_hello_that_fails_is_retried_later() {
    // An older gateway: no hello ALPN.
    let (gateway_addr, _rx) = hello_gateway(false).await;
    let port = dns_server().await;
    let routes = routes(port);
    *routes.app_version.lock().unwrap() = Some("1".into());
    route(routes, "localhost", gateway_addr);
    get_through(routes, port).await;
    let state = host_hello(routes);
    tokio::time::timeout(Duration::from_secs(10), async {
        while state.lock().unwrap().failures == 0 {
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
    })
    .await
    .expect("hello failed");
    let hello = state.lock().unwrap();
    assert!(!hello.delivered && !hello.sending);
    assert!(hello.next_at.is_some_and(|at| at > Instant::now()));
}

#[test]
fn failed_hellos_wait_longer_each_time_up_to_a_cap() {
    assert_eq!(hello_retry_after(1), RETRY_AFTER);
    assert_eq!(hello_retry_after(2), RETRY_AFTER * 2);
    assert_eq!(hello_retry_after(3), RETRY_AFTER * 4);
    assert_eq!(hello_retry_after(40), HELLO_MAX_RETRY);
}

#[test]
fn the_hello_says_only_the_kind_of_device_and_os() {
    let parse = |b: Vec<u8>| serde_json::from_slice::<serde_json::Value>(&b).unwrap();
    assert_eq!(
        parse(device_hello("Mac (Apple silicon)", "macOS", "1.0.18")),
        serde_json::json!({ "description": "Mac (Apple silicon) — macOS", "app": "1.0.18" })
    );
    assert_eq!(
        parse(device_hello("Linux PC", " \t", "1"))["description"],
        "Linux PC"
    );
    let long = "n".repeat(200);
    assert_eq!(
        parse(device_hello("Linux PC", &long, "1"))["description"]
            .as_str()
            .unwrap(),
        format!("Linux PC — {}", "n".repeat(MAX_OS_LABEL))
    );
    // Nothing from the user's own naming: only the build target.
    assert!([
        "Mac (Apple silicon)",
        "Mac (Intel)",
        "Windows PC",
        "Linux PC",
        "Computer"
    ]
    .contains(&device_kind()));
    assert_eq!(
        os_release_name("ID=arch\nNAME=\"Arch Linux\"\nPRETTY_NAME=\"Arch Linux\"\n").as_deref(),
        Some("Arch Linux")
    );
    assert_eq!(os_release_name("NAME=Ubuntu\n").as_deref(), Some("Ubuntu"));
    assert_eq!(os_release_name("PRETTY_NAME=x\n"), None);
    assert_eq!(os_release_name("NAME=\"\"\n"), None);
}
