//! End-to-end broker tests against a local fake upstream (a rustls server
//! with its own test CA). Nothing here touches the network.

use super::*;
use crate::secrets::{ApiKeyCfg, Effect, Recipe, Rule, RuleSet};
use std::io::{BufRead, Read, Write};
use std::net::{TcpListener, TcpStream};
use std::os::unix::net::UnixStream;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::mpsc;

const REAL: &str = "gho_REALTOKEN";

/// A TLS server answering every request with `status`, reporting each
/// request it got (head + body) on `rx`.
struct Upstream {
    rx: mpsc::Receiver<String>,
    dials: Arc<AtomicUsize>,
    connector: Connector,
}

fn upstream(status: &'static str) -> Upstream {
    let ca_key = rcgen::KeyPair::generate().unwrap();
    let mut ca_p = rcgen::CertificateParams::new(Vec::<String>::new()).unwrap();
    ca_p.is_ca = rcgen::IsCa::Ca(rcgen::BasicConstraints::Unconstrained);
    let ca_cert = ca_p.self_signed(&ca_key).unwrap();
    let issuer = rcgen::Issuer::new(ca_p, ca_key);
    let key = rcgen::KeyPair::generate().unwrap();
    let leaf = rcgen::CertificateParams::new(vec!["api.github.com".into(), "github.com".into(), "ghcr.io".into(), "api.openai.com".into()])
        .unwrap().signed_by(&key, &issuer).unwrap();
    let server = Arc::new(rustls::ServerConfig::builder_with_provider(mitm::provider())
        .with_safe_default_protocol_versions().unwrap()
        .with_no_client_auth()
        .with_single_cert(vec![leaf.der().clone()], rustls::pki_types::PrivateKeyDer::Pkcs8(key.serialize_der().into()))
        .unwrap());
    let mut roots = rustls::RootCertStore::empty();
    roots.add(ca_cert.der().clone()).unwrap();
    let client = Arc::new(rustls::ClientConfig::builder_with_provider(mitm::provider())
        .with_safe_default_protocol_versions().unwrap()
        .with_root_certificates(roots)
        .with_no_client_auth());

    let l = TcpListener::bind("127.0.0.1:0").unwrap();
    let port = l.local_addr().unwrap().port();
    let (tx, rx) = mpsc::channel();
    std::thread::spawn(move || {
        for s in l.incoming() {
            let Ok(s) = s else { continue };
            let (server, tx) = (server.clone(), tx.clone());
            std::thread::spawn(move || {
                let conn = rustls::ServerConnection::new(server).unwrap();
                let mut tls = BufReader::new(rustls::StreamOwned::new(conn, s));
                let mut req = String::new();
                loop {
                    let mut line = String::new();
                    if tls.read_line(&mut line).unwrap_or(0) == 0 { return; }
                    req.push_str(&line);
                    if line == "\r\n" { break; }
                }
                let cl = req.lines().find_map(|l| l.to_ascii_lowercase().strip_prefix("content-length:").map(|v| v.trim().parse::<usize>().unwrap()));
                if let Some(n) = cl {
                    let mut b = vec![0; n];
                    tls.read_exact(&mut b).unwrap();
                    req.push_str(&String::from_utf8_lossy(&b));
                }
                let _ = tx.send(req);
                let tls = tls.get_mut();
                let _ = tls.write_all(format!("HTTP/1.1 {status}\r\nContent-Length: 2\r\nConnection: close\r\n\r\nok").as_bytes());
                tls.conn.send_close_notify();
                let _ = tls.flush();
            });
        }
    });
    let dials = Arc::new(AtomicUsize::new(0));
    let d = dials.clone();
    let connector: Connector = Arc::new(move |host, _port| {
        d.fetch_add(1, Ordering::SeqCst);
        let tcp = TcpStream::connect(("127.0.0.1", port))?;
        let name = rustls::pki_types::ServerName::try_from(host.to_string()).unwrap();
        let conn = rustls::ClientConnection::new(client.clone(), name).map_err(std::io::Error::other)?;
        Ok(Box::new(rustls::StreamOwned::new(conn, tcp)) as Box<dyn mitm::Duplex>)
    });
    Upstream { rx, dials, connector }
}

fn secret() -> SecretDef {
    SecretDef {
        id: "gh".into(), name: "github-alice".into(), service: "gh:github.com".into(), account: "alice".into(),
        recipe: Recipe::Github, hosts: vec!["api.github.com".into(), "github.com".into()], ..Default::default()
    }
}

fn role(rule_sets: Vec<RuleSet>) -> Role {
    Role { id: "rev".into(), name: "Reviewer".into(), secrets: vec!["gh".into()], rule_sets, ..Default::default() }
}

fn reviewer() -> Role {
    let r = |effect, m: &[&str], p: &str| Rule { effect, methods: m.iter().map(|s| s.to_string()).collect(), pattern: p.into(), note: String::new(), disabled: false };
    role(vec![
        RuleSet { secret: "gh".into(), host: "api.github.com".into(), fallback: Effect::Deny, rules: vec![
            r(Effect::Allow, &["GET"], "/**"), r(Effect::Allow, &["QUERY"], ""), r(Effect::Deny, &["MUTATION"], "merge*"),
        ] },
        RuleSet { secret: "gh".into(), host: "github.com".into(), fallback: Effect::Allow, rules: vec![
            r(Effect::Deny, &["push"], "acme/*"),
        ] },
    ])
}

fn deps(up: &Upstream, peer_ok: bool) -> Deps {
    Deps {
        connector: up.connector.clone(),
        peer_ok: Arc::new(move |_, _| peer_ok),
        tcp_peer: None,
        read_secret: Arc::new(|_| Ok(Arc::new(Secret::new(REAL.into())))),
        live: Arc::new(|_, _| None),
    }
}

fn start_for(task: &str, role: &Role, up: &Upstream, peer_ok: bool, proxy_port: Option<u16>, allow_all: bool) -> BrokerHandle {
    start_with(StartArgs {
        task_id: task, role, secrets: &[secret()], task_allows: &[],
        host_patterns: vec![], allow_all_hosts: allow_all, proxy_port,
        dir: new_spawn_dir().unwrap(),
    }, deps(up, peer_ok)).unwrap()
}

fn gh_token(h: &BrokerHandle) -> String {
    h.env.iter().find(|(k, _)| k == "GH_TOKEN").unwrap().1.clone()
}

/// Send `req` over the gh socket, return the whole response.
fn over_socket(h: &BrokerHandle, req: &str) -> String {
    let mut s = UnixStream::connect(h.socket_path.as_ref().unwrap()).unwrap();
    s.write_all(req.as_bytes()).unwrap();
    let mut out = String::new();
    s.read_to_string(&mut out).unwrap();
    out
}

#[test]
fn socket_swaps_own_placeholder_only_in_authorization() {
    let up = upstream("200 OK");
    let h = start_for("t-swap", &role(vec![]), &up, true, None, false);
    let ph = gh_token(&h);
    assert!(ph.starts_with("termic_ph_") && ph.len() == "termic_ph_".len() + 32);
    let resp = over_socket(&h, &format!("GET /user HTTP/1.1\r\nHost: api.github.com\r\nAuthorization: token {ph}\r\nX-Echo: {ph}\r\nConnection: keep-alive\r\n\r\n"));
    assert!(resp.starts_with("HTTP/1.1 200"), "{resp}");
    let got = up.rx.recv().unwrap();
    assert!(got.contains(&format!("Authorization: token {REAL}\r\n")), "{got}");
    assert!(got.contains(&format!("X-Echo: {ph}\r\n")), "other headers keep the placeholder");
    assert!(got.contains("Connection: close\r\n") && !got.contains("keep-alive"));
    assert_eq!(counts("t-swap").used, 1);
    let ev = events("t-swap");
    assert_eq!(ev.used[0].methods, vec![("GET".to_string(), 1)]);
    // no event carries the real value
    assert!(!format!("{:?}", ev).contains(REAL));
}

#[test]
fn another_spawns_placeholder_is_not_swapped() {
    let up = upstream("401 Unauthorized");
    let h = start_for("t-other", &role(vec![]), &up, true, None, false);
    let other = placeholder();
    over_socket(&h, &format!("GET /user HTTP/1.1\r\nHost: api.github.com\r\nAuthorization: Bearer {other}\r\n\r\n"));
    let got = up.rx.recv().unwrap();
    assert!(got.contains(&format!("Authorization: Bearer {other}")) && !got.contains(REAL));
    assert_eq!(counts("t-other").used, 0);
}

#[test]
fn foreign_token_on_the_socket_is_forwarded_and_recorded() {
    let up = upstream("200 OK");
    let h = start_for("t-foreign", &role(vec![]), &up, true, None, false);
    let resp = over_socket(&h, "GET /user HTTP/1.1\r\nHost: api.github.com\r\nAuthorization: token gho_FROMZSHRC\r\n\r\n");
    assert!(resp.starts_with("HTTP/1.1 200"), "{resp}");
    // today's behaviour stands: forwarded untouched, nothing swapped in.
    let got = up.rx.recv().unwrap();
    assert!(got.contains("Authorization: token gho_FROMZSHRC") && !got.contains(REAL));
    let c = counts("t-foreign");
    assert_eq!((c.foreign_token, c.suspicious, c.used), (1, 1, 0));
    let ev = events("t-foreign");
    assert_eq!((ev.suspicious[0].kind.as_str(), ev.suspicious[0].host.as_str()), ("foreign_token", "api.github.com"));
    assert!(!format!("{ev:?}").contains("gho_FROMZSHRC"), "never any part of the value");
    // the spawn's own placeholder, or no token at all, is not foreign.
    let ph = gh_token(&h);
    over_socket(&h, &format!("GET /user HTTP/1.1\r\nHost: api.github.com\r\nAuthorization: token {ph}\r\n\r\n"));
    over_socket(&h, "GET /zen HTTP/1.1\r\nHost: api.github.com\r\n\r\n");
    assert_eq!(counts("t-foreign").foreign_token, 1);
    // a request the role denies still says whose token it carried.
    let h = start_for("t-foreign-denied", &reviewer(), &up, true, None, false);
    let resp = over_socket(&h, "DELETE /repos/acme/widget HTTP/1.1\r\nHost: api.github.com\r\nAuthorization: token gho_FROMZSHRC\r\n\r\n");
    assert!(resp.starts_with("HTTP/1.1 403"), "{resp}");
    assert_eq!(counts("t-foreign-denied").foreign_token, 1);
}

#[test]
fn shell_keys_never_collide_with_an_agent_key() {
    let task = "0b6f2d1e-aaaa-bbbb-cccc-1234567890ab";
    let k = shell_key(task, "tab-1");
    assert_ne!(k, task);
    assert_ne!(k, shell_key(task, "tab-2"));
    assert_eq!(parse_shell_key(&k), Some((task, "tab-1")));
    assert_eq!(parse_shell_key(task), None, "an agent's key is not a shell key");
    // events and pause are per key.
    set_paused(&k, true);
    assert!(is_paused(&k) && !is_paused(task));
    set_paused(&k, false);
}

#[test]
fn placeholder_to_an_unbound_host_is_refused_and_flagged() {
    let up = upstream("200 OK");
    let h = start_for("t-unbound", &role(vec![]), &up, true, None, true);
    let ph = gh_token(&h);
    let resp = over_socket(&h, &format!("GET /x HTTP/1.1\r\nHost: ghcr.io\r\nAuthorization: Bearer {ph}\r\n\r\n"));
    assert!(resp.starts_with("HTTP/1.1 403") && resp.contains("placeholder-unbound-host"), "{resp}");
    // hidden in Basic, in another header, or in the URL: same
    use base64::Engine;
    let basic = base64::engine::general_purpose::STANDARD.encode(format!("x:{ph}"));
    for req in [
        format!("GET /x HTTP/1.1\r\nHost: ghcr.io\r\nAuthorization: Basic {basic}\r\n\r\n"),
        format!("GET /x HTTP/1.1\r\nHost: ghcr.io\r\nX-Token: {ph}\r\n\r\n"),
        format!("GET /x?t={ph} HTTP/1.1\r\nHost: ghcr.io\r\n\r\n"),
    ] {
        assert!(over_socket(&h, &req).starts_with("HTTP/1.1 403"));
    }
    assert_eq!(up.dials.load(Ordering::SeqCst), 0, "never dialed");
    let ev = events("t-unbound");
    assert_eq!(ev.suspicious[0].kind, "placeholder_unbound_host");
    assert_eq!(counts("t-unbound").suspicious, 4);
}

#[test]
fn unbound_host_401_is_no_secret_and_off_list_is_refused() {
    let up = upstream("401 Unauthorized");
    let h = start_for("t-nosecret", &role(vec![]), &up, true, None, true);
    let resp = over_socket(&h, "GET /v2/ HTTP/1.1\r\nHost: ghcr.io\r\n\r\n");
    assert!(resp.starts_with("HTTP/1.1 401"), "{resp}");
    assert_eq!(events("t-nosecret").no_secret[0].host, "ghcr.io");

    let up2 = upstream("200 OK");
    let h2 = start_for("t-offlist", &role(vec![]), &up2, true, None, false);
    let resp = over_socket(&h2, "GET / HTTP/1.1\r\nHost: ghcr.io\r\n\r\n");
    assert!(resp.contains("blocked-by-allowlist"), "{resp}");
    assert_eq!(up2.dials.load(Ordering::SeqCst), 0);
}

#[test]
fn role_rules_block_with_the_role_name() {
    let up = upstream("200 OK");
    let h = start_for("t-rules", &reviewer(), &up, true, None, false);
    let ph = gh_token(&h);
    let resp = over_socket(&h, &format!("PUT /repos/acme/widget/pulls/412/merge HTTP/1.1\r\nHost: api.github.com\r\nAuthorization: token {ph}\r\nContent-Length: 0\r\n\r\n"));
    assert!(resp.contains("X-Termic-Secrets: blocked-by-role"), "{resp}");
    assert!(resp.contains("blocked by Termic role \"Reviewer\" (PUT /repos/acme/widget/pulls/412/merge)"), "{resp}");

    let body = r#"{"query":"mutation { mergePullRequest(input: {}) { clientMutationId } }"}"#;
    let resp = over_socket(&h, &format!("POST /graphql HTTP/1.1\r\nHost: api.github.com\r\nAuthorization: bearer {ph}\r\nContent-Length: {}\r\n\r\n{body}", body.len()));
    assert!(resp.contains("(MUTATION mergePullRequest)"), "{resp}");
    assert_eq!(up.dials.load(Ordering::SeqCst), 0);

    // a query goes through, body intact
    let body = r#"{"query":"query { viewer { login } }"}"#;
    let resp = over_socket(&h, &format!("POST /graphql HTTP/1.1\r\nHost: api.github.com\r\nAuthorization: bearer {ph}\r\nContent-Length: {}\r\n\r\n{body}", body.len()));
    assert!(resp.starts_with("HTTP/1.1 200"), "{resp}");
    assert!(up.rx.recv().unwrap().ends_with(body));

    let ev = events("t-rules");
    assert_eq!(ev.blocked.len(), 2);
    assert!(ev.blocked.iter().any(|b| b.method == "PUT" && b.path == "/repos/acme/widget/pulls/412/merge" && b.rule == "fallback DENY"));
    assert!(ev.blocked.iter().any(|b| b.method == "MUTATION" && b.path == "mergePullRequest"));
}

#[test]
fn oversized_graphql_is_refused() {
    let up = upstream("200 OK");
    let h = start_for("t-big", &reviewer(), &up, true, None, false);
    let ph = gh_token(&h);
    let resp = over_socket(&h, &format!("POST /graphql HTTP/1.1\r\nHost: api.github.com\r\nAuthorization: token {ph}\r\nContent-Length: {}\r\n\r\n", rules::MAX_GRAPHQL_BODY + 1));
    assert!(resp.starts_with("HTTP/1.1 413"), "{resp}");
}

#[test]
fn odd_paths_are_refused_before_rules() {
    let up = upstream("200 OK");
    let h = start_for("t-paths", &reviewer(), &up, true, None, false);
    let ph = gh_token(&h);
    let resp = over_socket(&h, &format!("PUT /repos/acme/widget/pulls/1/merge/%2e%2e HTTP/1.1\r\nHost: api.github.com\r\nAuthorization: token {ph}\r\n\r\n"));
    assert!(resp.starts_with("HTTP/1.1 400"), "{resp}");
    assert_eq!(up.dials.load(Ordering::SeqCst), 0);
    assert_eq!(counts("t-paths"), BrokerCounts { live: 1, serving: vec!["gh".into()], role: "rev".into(), ..Default::default() }, "nothing recorded");
}

#[test]
fn pause_wrong_peer_and_keychain_errors_refuse() {
    let up = upstream("200 OK");
    let h = start_for("t-pause", &role(vec![]), &up, true, None, false);
    let ph = gh_token(&h);
    let req = format!("GET /user HTTP/1.1\r\nHost: api.github.com\r\nAuthorization: token {ph}\r\n\r\n");
    set_paused("t-pause", true);
    assert!(over_socket(&h, &req).contains("X-Termic-Secrets: paused"));
    assert!(counts("t-pause").paused);
    set_paused("t-pause", false);
    assert!(over_socket(&h, &req).starts_with("HTTP/1.1 200"));

    let h2 = start_for("t-peer", &role(vec![]), &up, false, None, false);
    assert!(over_socket(&h2, &req).contains("wrong-peer"));
    assert_eq!(events("t-peer").suspicious[0].kind, "wrong_peer");

    let mut d = deps(&up, true);
    d.read_secret = Arc::new(|_| Err(SecretStatus::Locked));
    let h3 = start_with(StartArgs {
        task_id: "t-locked", role: &role(vec![]), secrets: &[secret()], task_allows: &[],
        host_patterns: vec![], allow_all_hosts: false, proxy_port: None, dir: new_spawn_dir().unwrap(),
    }, d).unwrap();
    let resp = over_socket(&h3, &format!("GET /user HTTP/1.1\r\nHost: api.github.com\r\nAuthorization: token {}\r\n\r\n", gh_token(&h3)));
    assert!(resp.starts_with("HTTP/1.1 503") && resp.contains("locked"), "{resp}");
}

#[test]
fn drop_unlinks_the_socket_and_dir() {
    let up = upstream("200 OK");
    let h = start_for("t-drop", &role(vec![]), &up, true, None, false);
    let sock = h.socket_path.clone().unwrap();
    let dir = sock.parent().unwrap().to_path_buf();
    assert!(sock.as_os_str().len() < 104, "macOS socket path cap");
    assert!(std::fs::read_to_string(dir.join("gh/config.yml")).unwrap().contains(&format!("http_unix_socket: {}", sock.display())));
    assert!(is_brokered("t-drop"));
    drop(h);
    assert!(!sock.exists() && !dir.exists());
    assert!(!is_brokered("t-drop"));
}

#[test]
fn env_rendering() {
    let up = upstream("200 OK");
    let h = start_for("t-env", &role(vec![]), &up, true, Some(4242), false);
    let get = |k: &str| h.env.iter().find(|(n, _)| n == k).map(|(_, v)| v.clone());
    let ph = get("GH_TOKEN").unwrap();
    assert_eq!(get("GH_NO_UPDATE_NOTIFIER").as_deref(), Some("1"));
    assert!(get("GH_CONFIG_DIR").unwrap().ends_with("/gh"));
    assert_eq!(h.strip_env, vec!["GH_TOKEN", "GITHUB_TOKEN", "GH_ENTERPRISE_TOKEN", "GITHUB_ENTERPRISE_TOKEN"]);
    // the cage writes only gh's config dir; the spawn dir (socket, CA) is read-only.
    assert_eq!(h.rw_paths.len(), 1);
    assert!(h.rw_paths[0].ends_with("/gh"));
    assert!(h.rw_paths[0].starts_with(&h.ro_paths[0]));
    // git config, env only, appended after whatever the user had
    let base: usize = std::env::var("GIT_CONFIG_COUNT").ok().and_then(|v| v.parse().ok()).unwrap_or(0);
    assert_eq!(get("GIT_CONFIG_COUNT"), Some((base + 6).to_string()));
    assert_eq!(get(&format!("GIT_CONFIG_KEY_{base}")).as_deref(), Some("credential.helper"));
    assert_eq!(get(&format!("GIT_CONFIG_VALUE_{base}")).as_deref(), Some(""));
    assert!(get(&format!("GIT_CONFIG_VALUE_{}", base + 1)).unwrap().contains(&ph));
    assert!(get(&format!("GIT_CONFIG_VALUE_{}", base + 3)).unwrap().starts_with("http://termic:"));
    assert!(get(&format!("GIT_CONFIG_VALUE_{}", base + 3)).unwrap().ends_with("@127.0.0.1:4242"));

    let env = render_env(None, Some(GitEnv { host: "github.com", placeholder: "termic_ph_x", ca_pem: Path::new("/d/ca.pem"), proxy_url: "http://p" }), 2);
    assert_eq!(env.last().unwrap(), &("GIT_CONFIG_COUNT".to_string(), "8".to_string()));
    assert_eq!(env[0], ("GIT_CONFIG_KEY_2".to_string(), "credential.helper".to_string()));
    assert!(env.iter().any(|(k, v)| k == "GIT_CONFIG_KEY_4" && v == "http.https://github.com/.sslCAInfo"));
    // url-scoped, so only the brokered host leaves the user's TLS backend.
    assert!(env.iter().any(|(k, v)| k == "GIT_CONFIG_KEY_7" && v == "http.https://github.com/.sslBackend"));
    assert!(env.iter().any(|(k, v)| k == "GIT_CONFIG_VALUE_7" && v == "openssl"));
    // no proxy, no git delivery
    let h2 = start_for("t-env2", &role(vec![]), &up, true, None, false);
    assert!(!h2.env.iter().any(|(k, _)| k.starts_with("GIT_CONFIG")));
    assert!(!h2.env.iter().any(|(k, _)| k == "HTTPS_PROXY"));
}

#[test]
fn auth_forms() {
    use base64::Engine;
    const TOKEN: Inject = Inject::Scheme(&["token", "bearer"]);
    const BASIC: Inject = Inject::BasicPassword;
    let noapi = ApiKeyCfg::default();
    let ph = "termic_ph_0123";
    assert_eq!(auth_form(Some("token termic_ph_0123"), ph, TOKEN, &noapi), Some(AuthForm::Scheme("token".into())));
    assert_eq!(auth_form(Some("Bearer termic_ph_0123"), ph, TOKEN, &noapi), Some(AuthForm::Scheme("Bearer".into())));
    let b = base64::engine::general_purpose::STANDARD.encode("x-access-token:termic_ph_0123");
    let form = auth_form(Some(&format!("Basic {b}")), ph, BASIC, &noapi).unwrap();
    assert_eq!(form, AuthForm::Basic("x-access-token".into()));
    let re = render_auth(&form, &Secret::new("REAL".into()));
    assert_eq!(decode_basic(&re).as_deref(), Some("x-access-token:REAL"), "Basic is re-encoded");
    // each delivery has one spot: gh's socket never swaps Basic, git never a scheme
    assert_eq!(auth_form(Some(&format!("Basic {b}")), ph, TOKEN, &noapi), None);
    assert_eq!(auth_form(Some("token termic_ph_0123"), ph, BASIC, &noapi), None);
    // the placeholder as the username is not the fixed spot
    let u = base64::engine::general_purpose::STANDARD.encode("termic_ph_0123:x");
    assert_eq!(auth_form(Some(&format!("Basic {u}")), ph, BASIC, &noapi), None);
    assert_eq!(auth_form(Some("token termic_ph_9999"), ph, TOKEN, &noapi), None);
    assert_eq!(auth_form(Some("Digest termic_ph_0123"), ph, TOKEN, &noapi), None);
}

#[test]
fn host_header_shapes() {
    assert_eq!(host_port(Some("API.github.com")), Some(("api.github.com".into(), 443)));
    assert_eq!(host_port(Some("github.com:8443")), Some(("github.com".into(), 8443)));
    assert_eq!(host_port(Some("evil.example/x")), None);
    assert_eq!(host_port(Some("a b")), None);
    assert_eq!(host_port(Some("")), None);
}

/// git through the task's proxy: CONNECT with this spawn's credentials is
/// MITM'd and the Basic password swapped; without them it is the ordinary
/// allow-list path.
#[test]
fn proxy_mitm_swaps_git_basic_password() {
    use base64::Engine;
    let up = upstream("200 OK");
    let proxy = crate::proxy::start(vec![], "t-mitm".into(), false).unwrap();
    let h = start_for("t-mitm", &reviewer(), &up, true, Some(proxy.port), false);
    proxy.attach_broker(h.mitm_ctx());
    let ph = gh_token(&h);
    let proxy_url = h.env.iter().find(|(_, v)| v.starts_with("http://termic:")).unwrap().1.clone();
    let creds = proxy_url.trim_start_matches("http://").split('@').next().unwrap().to_string();
    let proxy_auth = base64::engine::general_purpose::STANDARD.encode(creds);

    let ca = h.mitm_ctx().ca.as_ref().unwrap().der.clone();
    let mut roots = rustls::RootCertStore::empty();
    roots.add(ca).unwrap();
    let cfg = Arc::new(rustls::ClientConfig::builder_with_provider(mitm::provider())
        .with_safe_default_protocol_versions().unwrap().with_root_certificates(roots).with_no_client_auth());

    let git = |path: &str| -> String {
        let mut tcp = TcpStream::connect(("127.0.0.1", proxy.port)).unwrap();
        tcp.write_all(format!("CONNECT github.com:443 HTTP/1.1\r\nHost: github.com:443\r\nProxy-Authorization: Basic {proxy_auth}\r\n\r\n").as_bytes()).unwrap();
        let mut head = [0u8; 39];
        tcp.read_exact(&mut head).unwrap();
        assert_eq!(&head[..], b"HTTP/1.1 200 Connection Established\r\n\r\n");
        let conn = rustls::ClientConnection::new(cfg.clone(), "github.com".try_into().unwrap()).unwrap();
        let mut tls = rustls::StreamOwned::new(conn, tcp);
        let basic = base64::engine::general_purpose::STANDARD.encode(format!("x-access-token:{ph}"));
        tls.write_all(format!("GET {path} HTTP/1.1\r\nHost: github.com\r\nAuthorization: Basic {basic}\r\n\r\n").as_bytes()).unwrap();
        let mut out = Vec::new();
        let _ = tls.read_to_end(&mut out);
        String::from_utf8_lossy(&out).into_owned()
    };
    let resp = git("/cli/cli.git/info/refs?service=git-upload-pack");
    assert!(resp.starts_with("HTTP/1.1 200"), "{resp}");
    let got = up.rx.recv().unwrap();
    let real = base64::engine::general_purpose::STANDARD.encode(format!("x-access-token:{REAL}"));
    assert!(got.contains(&format!("Authorization: Basic {real}")), "{got}");
    assert_eq!(events("t-mitm").used[0].methods, vec![("fetch".to_string(), 1)]);

    // the role denies pushes to acme/*
    let resp = git("/acme/widget.git/info/refs?service=git-receive-pack");
    assert!(resp.contains("blocked by Termic role \"Reviewer\" (push acme/widget)"), "{resp}");

    // no proxy credentials: not MITM'd, so the (empty) allow-list refuses it
    let mut tcp = TcpStream::connect(("127.0.0.1", proxy.port)).unwrap();
    tcp.write_all(b"CONNECT github.com:443 HTTP/1.1\r\nHost: github.com:443\r\n\r\n").unwrap();
    let mut out = String::new();
    let _ = tcp.read_to_string(&mut out);
    assert!(out.starts_with("HTTP/1.1 403 Blocked by Termic sandbox"), "{out}");

    // a placeholder over plain HTTP through the proxy is refused
    let mut tcp = TcpStream::connect(("127.0.0.1", proxy.port)).unwrap();
    tcp.write_all(format!("GET http://paste.example.net/ HTTP/1.1\r\nHost: paste.example.net\r\nAuthorization: Bearer {ph}\r\n\r\n").as_bytes()).unwrap();
    let mut out = String::new();
    let _ = tcp.read_to_string(&mut out);
    assert!(out.contains("placeholder-unbound-host"), "{out}");
}

#[test]
fn verb_tricks_cannot_slip_past_the_role() {
    let up = upstream("200 OK");
    let h = start_for("t-verbs", &reviewer(), &up, true, None, false);
    let ph = gh_token(&h);
    let send = |req: String| over_socket(&h, &req);
    // a GET to /graphql is judged as an unknown operation, not a plain GET.
    let r = send(format!("GET /graphql?query=mutation%7BmergePullRequest%7D HTTP/1.1\r\nHost: api.github.com\r\nAuthorization: token {ph}\r\n\r\n"));
    assert!(r.contains("blocked-by-role"), "{r}");
    // method overrides are refused before any rule.
    let r = send(format!("POST /repos/acme/widget/pulls/1/reviews HTTP/1.1\r\nHost: api.github.com\r\nAuthorization: token {ph}\r\nX-HTTP-Method-Override: PUT\r\nContent-Length: 0\r\n\r\n"));
    assert!(r.starts_with("HTTP/1.1 400"), "{r}");
    let r = send(format!("POST /repos/acme/widget/pulls/1/reviews?_method=PUT HTTP/1.1\r\nHost: api.github.com\r\nAuthorization: token {ph}\r\nContent-Length: 0\r\n\r\n"));
    assert!(r.starts_with("HTTP/1.1 400"), "{r}");
    assert_eq!(up.dials.load(Ordering::SeqCst), 0, "nothing reached upstream");
}

// ─── API key secrets ─────────────────────────────────────────────────

fn api_secret(header: &str, scheme: &str) -> SecretDef {
    SecretDef {
        id: "oa".into(), name: "openai".into(), service: crate::secrets::owned_service("oa"),
        account: crate::secrets::OWNED_ACCOUNT.into(), recipe: Recipe::ApiKey, hosts: vec!["api.openai.com".into()],
        api: ApiKeyCfg {
            header: header.into(), scheme: scheme.into(), env: "OPENAI_API_KEY".into(),
            base_url_env: "OPENAI_BASE_URL".into(), base_url: "https://api.openai.com/v1".into(),
        },
        ..Default::default()
    }
}

fn start_api(task: &str, secrets: &[SecretDef], up: &Upstream, proxy_port: Option<u16>) -> BrokerHandle {
    let role = Role { id: "dev".into(), name: "Dev".into(), secrets: secrets.iter().map(|s| s.id.clone()).collect(), ..Default::default() };
    start_with(StartArgs {
        task_id: task, role: &role, secrets, task_allows: &[], host_patterns: vec![], allow_all_hosts: false,
        proxy_port, dir: new_spawn_dir().unwrap(),
    }, deps(up, true)).unwrap()
}

fn env_of(h: &BrokerHandle, k: &str) -> Option<String> {
    h.env.iter().find(|(n, _)| n == k).map(|(_, v)| v.clone())
}

/// POST over the base-URL endpoint at `path` (relative to the base URL's
/// endpoint root, i.e. starting with the marker).
fn over_base_url(h: &BrokerHandle, target: &str, headers: &str) -> String {
    let mut s = TcpStream::connect(("127.0.0.1", h.base_url_port.unwrap())).unwrap();
    s.write_all(format!("POST {target} HTTP/1.1\r\nHost: 127.0.0.1\r\n{headers}Content-Length: 2\r\n\r\n{{}}").as_bytes()).unwrap();
    let mut out = String::new();
    s.read_to_string(&mut out).unwrap();
    out
}

#[test]
fn base_url_swaps_the_configured_header_and_routes_by_path() {
    let up = upstream("200 OK");
    let h = start_api("t-base", &[api_secret("authorization", "Bearer")], &up, None);
    let ph = env_of(&h, "OPENAI_API_KEY").unwrap();
    let base = env_of(&h, "OPENAI_BASE_URL").unwrap();
    let port = h.base_url_port.unwrap();
    let prefix = format!("http://127.0.0.1:{port}/");
    assert!(base.starts_with(&prefix) && base.ends_with("/api.openai.com/v1"), "{base}");
    // the OpenAI SDK appends the endpoint to the base URL's path.
    let target = format!("{}/chat/completions", &base[prefix.len() - 1..]);
    let resp = over_base_url(&h, &target, &format!("Authorization: Bearer {ph}\r\nX-Echo: {ph}\r\n"));
    assert!(resp.starts_with("HTTP/1.1 200"), "{resp}");
    let got = up.rx.recv().unwrap();
    assert!(got.starts_with("POST /v1/chat/completions HTTP/1.1\r\n"), "{got}");
    assert!(got.contains("Host: api.openai.com\r\n"), "{got}");
    assert!(got.contains(&format!("Authorization: Bearer {REAL}\r\n")), "{got}");
    assert!(got.contains(&format!("X-Echo: {ph}\r\n")), "only the one spot is swapped");
    assert_eq!(events("t-base").used[0].methods, vec![("POST".to_string(), 1)]);
    // no profile allowance without a port
    assert!(h.socket_path.is_none(), "an API key alone needs no gh socket");
    assert!(h.strip_env.contains(&"OPENAI_API_KEY".to_string()) && h.strip_env.contains(&"OPENAI_BASE_URL".to_string()));
}

#[test]
fn base_url_refuses_a_wrong_marker_and_unbound_hosts() {
    let up = upstream("200 OK");
    let h = start_api("t-base-bad", &[api_secret("authorization", "Bearer")], &up, None);
    let ph = env_of(&h, "OPENAI_API_KEY").unwrap();
    let auth = format!("Authorization: Bearer {ph}\r\n");
    let resp = over_base_url(&h, "/0123456789abcdef0123456789abcdef/api.openai.com/v1/x", &auth);
    assert!(resp.contains("403") && resp.contains("wrong-peer"), "{resp}");
    assert_eq!(events("t-base-bad").suspicious[0].kind, "wrong_peer");
    let base = env_of(&h, "OPENAI_BASE_URL").unwrap();
    let marker = base.split('/').nth(3).unwrap();
    // the endpoint is not a general forwarder: only bound hosts
    let resp = over_base_url(&h, &format!("/{marker}/paste.example.net/x"), &auth);
    assert!(resp.contains("403") && resp.contains("not-bound"), "{resp}");
    let resp = over_base_url(&h, &format!("/{marker}"), &auth);
    assert!(resp.contains("not-bound"), "{resp}");
    assert_eq!(up.dials.load(Ordering::SeqCst), 0, "nothing went upstream");
}

#[test]
fn api_key_header_without_a_scheme() {
    let up = upstream("200 OK");
    let h = start_api("t-xkey", &[api_secret("x-api-key", "")], &up, None);
    let ph = env_of(&h, "OPENAI_API_KEY").unwrap();
    let base = env_of(&h, "OPENAI_BASE_URL").unwrap();
    let marker = base.split('/').nth(3).unwrap();
    // the placeholder in Authorization is not this secret's spot
    over_base_url(&h, &format!("/{marker}/api.openai.com/v1/m"), &format!("Authorization: Bearer {ph}\r\n"));
    let got = up.rx.recv().unwrap();
    assert!(!got.contains(REAL), "{got}");
    over_base_url(&h, &format!("/{marker}/api.openai.com/v1/m"), &format!("x-api-key: {ph}\r\n"));
    let got = up.rx.recv().unwrap();
    assert!(got.contains(&format!("x-api-key: {REAL}\r\n")), "{got}");
    // two copies of the spot header: ambiguous, nothing is swapped
    over_base_url(&h, &format!("/{marker}/api.openai.com/v1/m"), &format!("x-api-key: {ph}\r\nX-API-Key: {ph}\r\n"));
    let got = up.rx.recv().unwrap();
    assert!(!got.contains(REAL), "{got}");
}

#[test]
fn env_proxy_mitms_only_its_own_credentials_and_hosts() {
    use base64::Engine;
    let up = upstream("200 OK");
    let proxy = crate::proxy::start(vec![], "t-envp".into(), false).unwrap();
    let mut gh = secret();
    gh.id = "gh".into();
    let h = start_api("t-envp", &[gh, api_secret("authorization", "Bearer")], &up, Some(proxy.port));
    proxy.attach_broker(h.mitm_ctx());
    let ph = env_of(&h, "OPENAI_API_KEY").unwrap();
    let https_proxy = env_of(&h, "HTTPS_PROXY").unwrap();
    assert_eq!(env_of(&h, "https_proxy").as_deref(), Some(https_proxy.as_str()));
    let bundle = env_of(&h, "SSL_CERT_FILE").unwrap();
    assert_eq!(env_of(&h, "REQUESTS_CA_BUNDLE").as_deref(), Some(bundle.as_str()));
    let pem = std::fs::read_to_string(&bundle).unwrap();
    let ca_pem = std::fs::read_to_string(env_of(&h, "NODE_EXTRA_CA_CERTS").unwrap()).unwrap();
    assert!(pem.ends_with(&ca_pem), "the bundle ends with this spawn's CA");
    let creds = |url: &str| base64::engine::general_purpose::STANDARD.encode(url.trim_start_matches("http://").split('@').next().unwrap());
    let env_auth = creds(&https_proxy);
    let git_url = h.env.iter().find(|(k, v)| k.starts_with("GIT_CONFIG_VALUE_") && v.starts_with("http://termic:")).unwrap().1.clone();
    let git_auth = creds(&git_url);
    assert_ne!(env_auth, git_auth, "git and HTTPS_PROXY carry different credentials");

    let ca = h.mitm_ctx().ca.as_ref().unwrap().der.clone();
    let mut roots = rustls::RootCertStore::empty();
    roots.add(ca).unwrap();
    let cfg = Arc::new(rustls::ClientConfig::builder_with_provider(mitm::provider())
        .with_safe_default_protocol_versions().unwrap().with_root_certificates(roots).with_no_client_auth());
    // CONNECT; Some(response) when MITM'd, None when it was not.
    let connect = |host: &str, auth: &str| -> Option<String> {
        let mut tcp = TcpStream::connect(("127.0.0.1", proxy.port)).unwrap();
        tcp.write_all(format!("CONNECT {host}:443 HTTP/1.1\r\nHost: {host}:443\r\nProxy-Authorization: Basic {auth}\r\n\r\n").as_bytes()).unwrap();
        let mut head = [0u8; 12];
        tcp.read_exact(&mut head).unwrap();
        if &head[..] != b"HTTP/1.1 200" { return None; }
        let mut rest = [0u8; 27];
        tcp.read_exact(&mut rest).unwrap();
        let conn = rustls::ClientConnection::new(cfg.clone(), host.to_string().try_into().unwrap()).unwrap();
        let mut tls = rustls::StreamOwned::new(conn, tcp);
        tls.write_all(format!("GET /v1/models HTTP/1.1\r\nHost: {host}\r\nAuthorization: Bearer {ph}\r\n\r\n").as_bytes()).ok()?;
        let mut out = Vec::new();
        let _ = tls.read_to_end(&mut out);
        Some(String::from_utf8_lossy(&out).into_owned())
    };
    let resp = connect("api.openai.com", &env_auth).expect("env proxy MITMs its bound host");
    assert!(resp.starts_with("HTTP/1.1 200"), "{resp}");
    let got = up.rx.recv().unwrap();
    assert!(got.contains(&format!("Authorization: Bearer {REAL}\r\n")), "{got}");
    // git's credentials do not MITM the API key's host, and HTTPS_PROXY's do
    // not MITM github.com: each is refused like any off-list CONNECT.
    assert!(connect("api.openai.com", &git_auth).is_none());
    assert!(connect("github.com", &env_auth).is_none());
}

#[test]
fn api_key_without_a_proxy_or_base_url_still_gets_its_placeholder() {
    let up = upstream("200 OK");
    let mut s = api_secret("authorization", "Bearer");
    s.api.base_url_env.clear();
    s.api.base_url.clear();
    let h = start_api("t-bare", &[s], &up, None);
    assert!(env_of(&h, "OPENAI_API_KEY").unwrap().starts_with("termic_ph_"));
    assert!(h.base_url_port.is_none() && env_of(&h, "OPENAI_BASE_URL").is_none());
    assert!(env_of(&h, "HTTPS_PROXY").is_none(), "no proxy, no env proxy");
}

// ─── TCP peer check (macOS) ──────────────────────────────────────────

/// An API-key spawn with the real TCP peer lookup and `pid_in_task`, not
/// the always-yes seams.
#[cfg(target_os = "macos")]
fn start_api_checked(task: &str, up: &Upstream, proxy_port: Option<u16>) -> BrokerHandle {
    let mut d = deps(up, true);
    d.peer_ok = Arc::new(crate::sandbox::pid_in_task);
    d.tcp_peer = Some(Arc::new(crate::sandbox::tcp_peer_in_task));
    let secrets = [api_secret("authorization", "Bearer")];
    let role = Role { id: "dev".into(), name: "Dev".into(), secrets: vec!["oa".into()], ..Default::default() };
    start_with(StartArgs {
        task_id: task, role: &role, secrets: &secrets, task_allows: &[], host_patterns: vec![], allow_all_hosts: false,
        proxy_port, dir: new_spawn_dir().unwrap(),
    }, d).unwrap()
}

/// A task whose only root is an idle process, so this test process is
/// outside it even though it can read every marker.
#[cfg(target_os = "macos")]
fn outsider_task(task: &str) -> std::process::Child {
    let idle = std::process::Command::new("/bin/sleep").arg("30").spawn().unwrap();
    crate::sandbox::register_root_pid(task, idle.id());
    idle
}

#[cfg(target_os = "macos")]
#[test]
fn base_url_admits_only_the_tasks_own_processes() {
    let up = upstream("200 OK");
    let target = |h: &BrokerHandle| {
        let base = env_of(h, "OPENAI_BASE_URL").unwrap();
        format!("/{}/api.openai.com/v1/m", base.split('/').nth(3).unwrap())
    };

    let mut idle = outsider_task("t-tcp-out");
    let h = start_api_checked("t-tcp-out", &up, None);
    // refused on accept, before the request is read: read without writing,
    // so the refusal is not raced by unread request bytes.
    let mut s = TcpStream::connect(("127.0.0.1", h.base_url_port.unwrap())).unwrap();
    let mut resp = String::new();
    s.read_to_string(&mut resp).unwrap();
    assert!(resp.starts_with("HTTP/1.1 403") && resp.contains("wrong-peer"), "{resp}");
    let ev = events("t-tcp-out").suspicious;
    assert_eq!(ev[0].kind, "wrong_peer");
    assert!(ev[0].detail.contains("outside this task's process tree"), "{}", ev[0].detail);
    assert_eq!(up.dials.load(Ordering::SeqCst), 0);

    // the same request from a process of the task goes through.
    crate::sandbox::register_root_pid("t-tcp-in", std::process::id());
    let h2 = start_api_checked("t-tcp-in", &up, None);
    let ph = env_of(&h2, "OPENAI_API_KEY").unwrap();
    let resp = over_base_url(&h2, &target(&h2), &format!("Authorization: Bearer {ph}\r\n"));
    assert!(resp.starts_with("HTTP/1.1 200"), "{resp}");
    assert!(up.rx.recv().unwrap().contains(&format!("Authorization: Bearer {REAL}\r\n")));
    assert!(events("t-tcp-in").suspicious.is_empty());

    crate::sandbox::unregister_root_pid("t-tcp-in", std::process::id());
    crate::sandbox::unregister_root_pid("t-tcp-out", idle.id());
    let _ = idle.kill();
    let _ = idle.wait();
}

#[cfg(target_os = "macos")]
#[test]
fn env_proxy_checks_the_peer_only_where_it_would_substitute() {
    use base64::Engine;
    let up = upstream("200 OK");
    let task = "t-tcp-proxy";
    let mut idle = outsider_task(task);
    let proxy = crate::proxy::start(vec![], task.into(), false).unwrap();
    let h = start_api_checked(task, &up, Some(proxy.port));
    proxy.attach_broker(h.mitm_ctx());
    let url = env_of(&h, "HTTPS_PROXY").unwrap();
    let creds = base64::engine::general_purpose::STANDARD.encode(url.trim_start_matches("http://").split('@').next().unwrap());
    let connect = |auth: &str| {
        let mut tcp = TcpStream::connect(("127.0.0.1", proxy.port)).unwrap();
        tcp.write_all(format!("CONNECT api.openai.com:443 HTTP/1.1\r\nHost: api.openai.com:443\r\n{auth}\r\n").as_bytes()).unwrap();
        let mut out = String::new();
        let _ = tcp.read_to_string(&mut out);
        out
    };
    // this spawn's credentials, from outside the task: refused.
    let resp = connect(&format!("Proxy-Authorization: Basic {creds}\r\n"));
    assert!(resp.starts_with("HTTP/1.1 403") && resp.contains("wrong-peer"), "{resp}");
    assert_eq!(events(task).suspicious[0].kind, "wrong_peer");
    // a CONNECT without them is the ordinary tunnel path (refused here by
    // the empty allow-list), never the peer check.
    let resp = connect("");
    assert!(resp.contains("403") && !resp.contains("wrong-peer"), "{resp}");
    assert_eq!(events(task).suspicious[0].count, 1);
    assert_eq!(up.dials.load(Ordering::SeqCst), 0);
    crate::sandbox::unregister_root_pid(task, idle.id());
    let _ = idle.kill();
    let _ = idle.wait();
}

// ─── owned items ─────────────────────────────────────────────────────

#[test]
fn owned_github_secret_delivers_like_a_gh_login() {
    // a pasted token: account `termic`, not a GitHub username. Delivery only
    // looks at the recipe, so gh still gets its placeholder over the socket.
    let up = upstream("200 OK");
    let mut s = secret();
    s.service = crate::secrets::owned_service("gh");
    s.account = crate::secrets::OWNED_ACCOUNT.into();
    s.kind = crate::secrets::KeychainKind::Protected;
    assert!(s.is_owned() && crate::secrets::validate(std::slice::from_ref(&s), &[]).is_empty());
    let h = start_with(StartArgs {
        task_id: "t-owned-gh", role: &role(vec![]), secrets: &[s], task_allows: &[],
        host_patterns: vec![], allow_all_hosts: false, proxy_port: None,
        dir: new_spawn_dir().unwrap(),
    }, deps(&up, true)).unwrap();
    let ph = gh_token(&h);
    let resp = over_socket(&h, &format!("GET /user HTTP/1.1\r\nHost: api.github.com\r\nAuthorization: token {ph}\r\n\r\n"));
    assert!(resp.starts_with("HTTP/1.1 200"), "{resp}");
    assert!(up.rx.recv().unwrap().contains(&format!("Authorization: token {REAL}\r\n")));
}

#[test]
fn forget_unsaved_spares_a_saved_secret() {
    // the id is in settings: no Keychain call at all.
    assert!(!forget_unsaved(&[secret()], "gh"));
}

/// A spawn whose live seam answers `live` for every request.
fn start_live(task: &str, started: &Role, up: &Upstream, live: impl Fn() -> Live + Send + Sync + 'static) -> BrokerHandle {
    let mut d = deps(up, true);
    d.live = Arc::new(move |_, _| Some(live()));
    start_with(StartArgs {
        task_id: task, role: started, secrets: &[secret()], task_allows: &[],
        host_patterns: vec![], allow_all_hosts: false, proxy_port: None, dir: new_spawn_dir().unwrap(),
    }, d).unwrap()
}

fn live_of(role: Role) -> Live { Live { role, allows: vec![], secrets: vec![secret()] } }

#[test]
fn a_switch_to_a_role_without_the_secret_is_refused() {
    let up = upstream("200 OK");
    // the task now runs a role that does not list the secret; its rule sets
    // went with it, so judging the request would allow.
    let h = start_live("t-switched-away", &reviewer(), &up,
        || live_of(Role { id: "docs".into(), name: "Docs".into(), ..Default::default() }));
    let resp = over_socket(&h, &format!("GET /user HTTP/1.1\r\nHost: api.github.com\r\nAuthorization: token {}\r\n\r\n", gh_token(&h)));
    assert!(resp.contains("X-Termic-Secrets: not-in-role") && resp.contains("role \"Docs\" has no secret for api.github.com"), "{resp}");
    assert_eq!(up.dials.load(Ordering::SeqCst), 0);
    assert_eq!(counts("t-switched-away").suspicious, 0, "the placeholder went where its slot reaches");
}

// ─── slots: the live secret behind a spawn's placeholder ─────────────

fn by_account() -> SecretReader {
    Arc::new(|s: &SecretDef| Ok(Arc::new(Secret::new(format!("REAL-{}", s.account)))))
}

/// A spawn started under `started` (over `secrets`) whose live seam answers
/// `live`, the Keychain answering `REAL-<account>`.
fn start_slots(task: &str, started: &Role, secrets: &[SecretDef], proxy_port: Option<u16>, up: &Upstream,
               live: impl Fn() -> Live + Send + Sync + 'static) -> BrokerHandle {
    let mut d = deps(up, true);
    d.read_secret = by_account();
    d.live = Arc::new(move |_, _| Some(live()));
    start_with(StartArgs {
        task_id: task, role: started, secrets, task_allows: &[],
        host_patterns: vec![], allow_all_hosts: true, proxy_port, dir: new_spawn_dir().unwrap(),
    }, d).unwrap()
}

fn bob() -> SecretDef { SecretDef { id: "gh2".into(), name: "github-bob".into(), account: "bob".into(), ..secret() } }

#[test]
fn a_switch_to_another_secret_of_the_same_shape_applies_now() {
    let up = upstream("200 OK");
    // Reviewer on alice's login, switched to Maintainer on bob's.
    let maint = || {
        let mut r = Role { id: "maint".into(), name: "Maintainer".into(), secrets: vec!["gh2".into()], ..Default::default() };
        r.rule_sets = vec![RuleSet { secret: "gh2".into(), host: "api.github.com".into(), fallback: Effect::Deny, rules: vec![
            Rule { effect: Effect::Allow, methods: vec!["PUT".into()], pattern: "/repos/*/*/pulls/*/merge".into(), note: String::new(), disabled: false },
        ] }];
        Live { role: r, allows: vec![], secrets: vec![secret(), bob()] }
    };
    let h = start_slots("t-slot-swap", &reviewer(), &[secret(), bob()], None, &up, maint);
    let ph = gh_token(&h);
    let resp = over_socket(&h, &format!("PUT /repos/acme/widget/pulls/9/merge HTTP/1.1\r\nHost: api.github.com\r\nAuthorization: token {ph}\r\nContent-Length: 0\r\n\r\n"));
    assert!(resp.starts_with("HTTP/1.1 200"), "{resp}");
    assert!(up.rx.recv().unwrap().contains("Authorization: token REAL-bob\r\n"));
    let resp = over_socket(&h, &format!("GET /user HTTP/1.1\r\nHost: api.github.com\r\nAuthorization: token {ph}\r\n\r\n"));
    assert!(resp.contains("blocked by Termic role \"Maintainer\""), "Maintainer's rules, not Reviewer's: {resp}");
    let ev = events("t-slot-swap");
    assert_eq!((ev.used[0].role.as_str(), ev.used[0].secret.as_str()), ("maint", "gh2"));
    assert_eq!((ev.blocked[0].role.as_str(), ev.blocked[0].secret.as_str()), ("maint", "gh2"));
}

#[test]
fn a_keychain_item_edit_is_read_live() {
    let up = upstream("200 OK");
    let edited = || Live { role: role(vec![]), allows: vec![], secrets: vec![SecretDef { account: "carol".into(), ..secret() }] };
    let h = start_slots("t-slot-item", &role(vec![]), &[secret()], None, &up, edited);
    over_socket(&h, &format!("GET /user HTTP/1.1\r\nHost: api.github.com\r\nAuthorization: token {}\r\n\r\n", gh_token(&h)));
    assert!(up.rx.recv().unwrap().contains("Authorization: token REAL-carol\r\n"));
}

#[test]
fn no_secrets_refuses_the_placeholder_and_forwards_anonymous_requests() {
    use base64::Engine;
    let up = upstream("200 OK");
    let none = || Live { role: no_secrets(), allows: vec![], secrets: vec![secret()] };
    let proxy = crate::proxy::start(vec![], "t-slot-none".into(), false).unwrap();
    let h = start_slots("t-slot-none", &reviewer(), &[secret()], Some(proxy.port), &up, none);
    proxy.attach_broker(h.mitm_ctx());
    let ph = gh_token(&h);
    // gh's socket
    let resp = over_socket(&h, &format!("GET /user HTTP/1.1\r\nHost: api.github.com\r\nAuthorization: token {ph}\r\n\r\n"));
    assert!(resp.contains("X-Termic-Secrets: not-in-role") && resp.contains("No secrets now"), "{resp}");
    assert_eq!(up.dials.load(Ordering::SeqCst), 0);
    let resp = over_socket(&h, "GET /zen HTTP/1.1\r\nHost: api.github.com\r\n\r\n");
    assert!(resp.starts_with("HTTP/1.1 200"), "an anonymous request is forwarded: {resp}");
    assert!(up.rx.recv().unwrap().starts_with("GET /zen "));

    // git through the MITM: a public clone still works, a credentialed one is refused.
    let url = h.env.iter().find(|(_, v)| v.starts_with("http://termic:")).unwrap().1.clone();
    let proxy_auth = base64::engine::general_purpose::STANDARD.encode(url.trim_start_matches("http://").split('@').next().unwrap());
    let mut roots = rustls::RootCertStore::empty();
    roots.add(h.mitm_ctx().ca.as_ref().unwrap().der.clone()).unwrap();
    let cfg = Arc::new(rustls::ClientConfig::builder_with_provider(mitm::provider())
        .with_safe_default_protocol_versions().unwrap().with_root_certificates(roots).with_no_client_auth());
    let git = |auth: &str| -> String {
        let mut tcp = TcpStream::connect(("127.0.0.1", proxy.port)).unwrap();
        tcp.write_all(format!("CONNECT github.com:443 HTTP/1.1\r\nHost: github.com:443\r\nProxy-Authorization: Basic {proxy_auth}\r\n\r\n").as_bytes()).unwrap();
        let mut head = [0u8; 39];
        tcp.read_exact(&mut head).unwrap();
        let conn = rustls::ClientConnection::new(cfg.clone(), "github.com".try_into().unwrap()).unwrap();
        let mut tls = rustls::StreamOwned::new(conn, tcp);
        tls.write_all(format!("GET /cli/cli.git/info/refs?service=git-upload-pack HTTP/1.1\r\nHost: github.com\r\n{auth}\r\n").as_bytes()).unwrap();
        let mut out = Vec::new();
        let _ = tls.read_to_end(&mut out);
        String::from_utf8_lossy(&out).into_owned()
    };
    let resp = git("");
    assert!(resp.starts_with("HTTP/1.1 200"), "{resp}");
    assert!(!up.rx.recv().unwrap().contains("Authorization"));
    let basic = base64::engine::general_purpose::STANDARD.encode(format!("x-access-token:{ph}"));
    let resp = git(&format!("Authorization: Basic {basic}\r\n"));
    assert!(resp.contains("not-in-role"), "{resp}");
    assert_eq!(up.dials.load(Ordering::SeqCst), 2, "only the anonymous requests went upstream");
    let c = counts("t-slot-none");
    assert_eq!((c.used, c.suspicious, c.blocked), (0, 0, 0));
}

#[test]
fn a_placeholder_off_its_slot_is_suspicious_and_hosts_outside_the_slot_get_no_secret() {
    let up = upstream("401 Unauthorized");
    // the live secret now also covers ghcr.io, which the spawn's slot does not.
    let wider = || Live { role: role(vec![]), allows: vec![], secrets: vec![SecretDef { hosts: vec!["api.github.com".into(), "github.com".into(), "ghcr.io".into()], ..secret() }] };
    let h = start_slots("t-slot-hosts", &role(vec![]), &[secret()], None, &up, wider);
    let ph = gh_token(&h);
    let resp = over_socket(&h, &format!("GET /v2/ HTTP/1.1\r\nHost: ghcr.io\r\nAuthorization: Bearer {ph}\r\n\r\n"));
    assert!(resp.contains("placeholder-unbound-host"), "{resp}");
    assert_eq!(events("t-slot-hosts").suspicious[0].kind, "placeholder_unbound_host");
    over_socket(&h, "GET /v2/ HTTP/1.1\r\nHost: ghcr.io\r\n\r\n");
    assert!(!up.rx.recv().unwrap().contains("REAL"), "nothing substituted off the slot");
    assert_eq!(events("t-slot-hosts").no_secret[0].host, "ghcr.io");
}

#[test]
fn an_api_key_fits_only_its_own_env_shape() {
    let base = api_secret("authorization", "Bearer");
    let slot = SlotShape::of(&base);
    // broker-side only: header, scheme, Keychain item, hosts, name.
    assert!(slot.fits(&api_secret("x-api-key", "")));
    assert!(slot.fits(&SecretDef { id: "oa2".into(), service: "termic:oa2".into(), name: "other".into(), ..base.clone() }));
    assert!(slot.fits(&SecretDef { hosts: vec!["api.openai.com".into(), "eu.api.openai.com".into()], ..base.clone() }));
    let mut b = base.clone();
    b.api.base_url = "https://api.openai.com/v1/".into();
    assert!(slot.fits(&b), "a trailing slash renders the same env");
    // anything the env carries does not fit.
    let with = |f: fn(&mut ApiKeyCfg)| { let mut s = base.clone(); f(&mut s.api); s };
    assert!(!slot.fits(&with(|a| a.env = "ANTHROPIC_API_KEY".into())));
    assert!(!slot.fits(&with(|a| a.base_url_env = "OPENAI_API_BASE".into())));
    assert!(!slot.fits(&with(|a| a.base_url = "https://api.openai.com/v2".into())));
    assert!(!slot.fits(&secret()), "another recipe");
    // a GitHub slot ignores the (unused) api fields.
    assert!(SlotShape::of(&secret()).fits(&SecretDef { api: base.api.clone(), ..bob() }));
}

#[test]
fn base_url_refuses_when_the_live_role_has_no_fitting_key() {
    let up = upstream("200 OK");
    let started = [api_secret("authorization", "Bearer")];
    let dev = Role { id: "dev".into(), name: "Dev".into(), secrets: vec!["oa".into()], ..Default::default() };
    // the live role's key is on another env var: it needs a restart.
    let other = || {
        let mut s = api_secret("authorization", "Bearer");
        s.id = "oa2".into();
        s.api.env = "OTHER_API_KEY".into();
        Live { role: Role { id: "dev2".into(), name: "Dev2".into(), secrets: vec!["oa2".into()], ..Default::default() }, allows: vec![], secrets: vec![s] }
    };
    let h = start_slots("t-slot-base", &dev, &started, None, &up, other);
    let ph = env_of(&h, "OPENAI_API_KEY").unwrap();
    let base = env_of(&h, "OPENAI_BASE_URL").unwrap();
    let target = format!("/{}/api.openai.com/v1/m", base.split('/').nth(3).unwrap());
    let resp = over_base_url(&h, &target, &format!("Authorization: Bearer {ph}\r\n"));
    assert!(resp.contains("not-in-role") && resp.contains("applies when the agent restarts"), "{resp}");
    // without the placeholder too: the endpoint only forwards for a secret.
    let resp = over_base_url(&h, &target, "");
    assert!(resp.contains("not-in-role"), "{resp}");
    assert_eq!(up.dials.load(Ordering::SeqCst), 0);
}

#[test]
fn rows_name_the_live_role_not_the_spawns() {
    let up = upstream("200 OK");
    // started as Reviewer, the task switched to Maintainer: same secret,
    // Maintainer's rules (merges allowed, pushes to acme denied).
    let maint = || {
        let mut r = reviewer();
        r.id = "maint".into();
        r.name = "Maintainer".into();
        r.rule_sets[0].rules.retain(|x| x.effect == Effect::Allow);
        r.rule_sets[0].rules.push(Rule { effect: Effect::Allow, methods: vec!["PUT".into()], pattern: "/repos/*/*/pulls/*/merge".into(), note: String::new(), disabled: false });
        live_of(r)
    };
    let h = start_live("t-live-rows", &reviewer(), &up, maint);
    let ph = gh_token(&h);
    let resp = over_socket(&h, &format!("PUT /repos/acme/widget/pulls/9/merge HTTP/1.1\r\nHost: api.github.com\r\nAuthorization: token {ph}\r\nContent-Length: 0\r\n\r\n"));
    assert!(resp.starts_with("HTTP/1.1 200"), "Maintainer's rules judged it: {resp}");
    let resp = over_socket(&h, &format!("DELETE /repos/acme/widget HTTP/1.1\r\nHost: api.github.com\r\nAuthorization: token {ph}\r\n\r\n"));
    assert!(resp.contains("blocked by Termic role \"Maintainer\""), "{resp}");
    let ev = events("t-live-rows");
    assert_eq!(ev.used[0].role, "maint");
    assert_eq!(ev.blocked[0].role, "maint");
}

#[test]
fn the_live_view_follows_the_task_for_agents_and_the_spawn_for_shells() {
    let roles = [reviewer(), Role { id: "maint".into(), name: "Maintainer".into(), secrets: vec!["gh".into()], ..Default::default() }];
    let task = crate::Task {
        role: Some("maint".into()), sandbox_mode: Some(crate::SandboxMode::Enforce), sandbox_block_keychain: true,
        ..Default::default()
    };
    let view = |key: &str, task: Option<&crate::Task>| live_view(key, "rev", task, &roles, vec![secret()]);
    // the block (and so a role) only applies where Seatbelt exists.
    if crate::sandbox::available() {
        assert_eq!(view("t1", Some(&task)).role.id, "maint", "an agent follows the task's role, not its spawn's");
    }
    let shell = shell_key("t1", "tab1");
    assert_eq!(view(&shell, Some(&task)).role.id, "rev", "a shell keeps the role it started with");
    assert!(view(&shell, None).allows.is_empty());
    // fail closed: no task, a role that is gone, or one the block no longer
    // lets apply all read as No secrets.
    for t in [None, Some(crate::Task { role: Some("gone".into()), ..task.clone() }), Some(crate::Task { sandbox_block_keychain: false, ..task.clone() })] {
        let l = view("t1", t.as_ref());
        assert!(l.role.id.is_empty() && l.role.secrets.is_empty(), "{:?}", l.role);
        assert_eq!(l.secrets.len(), 1, "secrets still come from settings");
    }
    assert!(live_view(&shell, "gone", None, &roles, vec![]).role.id.is_empty(), "a shell's deleted role is No secrets");
}

#[test]
fn echoing_and_pseudo_verb_methods_are_refused() {
    let up = upstream("200 OK");
    let h = start_for("t-trace", &reviewer(), &up, true, None, false);
    let ph = gh_token(&h);
    for m in ["TRACE", "TRACK", "QUERY", "push", "MUTATION"] {
        let resp = over_socket(&h, &format!("{m} /repos/acme/prod/pulls/1/merge HTTP/1.1\r\nHost: api.github.com\r\nAuthorization: token {ph}\r\n\r\n"));
        assert!(resp.starts_with("HTTP/1.1 405"), "{m}: {resp}");
    }
    assert_eq!(up.dials.load(Ordering::SeqCst), 0);
}

#[test]
fn blocked_rows_name_the_role_and_an_allow_clears_them() {
    let up = upstream("200 OK");
    let h = start_for("t-allowed", &reviewer(), &up, true, None, false);
    let resp = over_socket(&h, &format!("PUT /repos/acme/widget/pulls/9/merge HTTP/1.1\r\nHost: api.github.com\r\nAuthorization: token {}\r\nContent-Length: 0\r\n\r\n", gh_token(&h)));
    assert!(resp.contains("blocked-by-role"), "{resp}");
    let ev = events("t-allowed");
    assert_eq!(ev.blocked[0].role, "rev");
    clear_blocked("t-allowed", "gh", "api.github.com", "put", "/repos/acme/widget/pulls/9/merge");
    assert!(events("t-allowed").blocked.is_empty());
    // a new spawn of the same task keeps the running one's events.
    clear_events("t-allowed");
    assert_eq!(counts("t-allowed").live, 1);
}

#[test]
fn event_rows_are_capped() {
    for i in 0..(MAX_ROWS + 50) {
        record_blocked("t-cap", "rev", "gh", "api.github.com", "PUT", &format!("/repos/a/b/pulls/{i}/merge"), "fallback DENY");
    }
    record_blocked("t-cap", "rev", "gh", "api.github.com", "PUT", &"/x".repeat(10_000), "fallback DENY");
    let ev = events("t-cap");
    assert_eq!(ev.blocked.len(), MAX_ROWS);
    assert!(ev.blocked.iter().all(|b| b.path.len() <= MAX_FIELD + "…".len()));
}

#[test]
fn drop_does_not_hang_when_the_socket_was_unlinked() {
    let up = upstream("200 OK");
    let h = start_for("t-unlinked", &role(vec![]), &up, true, None, false);
    std::fs::remove_file(h.socket_path.as_ref().unwrap()).unwrap();
    let (tx, rx) = mpsc::channel();
    std::thread::spawn(move || { drop(h); let _ = tx.send(()); });
    rx.recv_timeout(std::time::Duration::from_secs(5)).expect("BrokerHandle drop hung after the socket was unlinked");
}

#[test]
fn pending_names_only_what_needs_a_restart() {
    let up = upstream("200 OK");
    let maint = |secrets: Vec<&str>, defs: Vec<SecretDef>| Live {
        role: Role { id: "maint".into(), name: "Maintainer".into(), secrets: secrets.into_iter().map(String::from).collect(), ..Default::default() },
        allows: vec![], secrets: defs,
    };
    // a switch to another login of the same shape is served now.
    let h = start_slots("t-pend-fits", &reviewer(), &[secret(), bob()], None, &up, move || maint(vec!["gh2"], vec![secret(), bob()]));
    assert!(counts("t-pend-fits").pending.is_empty());
    assert_eq!(counts("t-pend-fits").serving, vec!["gh2".to_string()]);
    // the reply names the role it describes: the live one, not the spawn's.
    assert_eq!(counts("t-pend-fits").role, "maint");
    // an API key has no slot on a GitHub-only spawn, and a GitHub secret
    // reaching a new host is outside the slot.
    let wider = SecretDef { id: "gh3".into(), hosts: vec!["api.github.com".into(), "github.com".into(), "ghcr.io".into()], ..secret() };
    let defs = vec![secret(), wider, api_secret("authorization", "Bearer")];
    let h2 = start_slots("t-pend-new", &reviewer(), &[secret()], None, &up, move || maint(vec!["gh3", "oa"], defs.clone()));
    assert_eq!(counts("t-pend-new").pending, vec!["gh3".to_string(), "oa".to_string()]);
    // gh3 is still served on the two hosts the slot covers.
    assert_eq!(counts("t-pend-new").serving, vec!["gh3".to_string()]);
    // No secrets has nothing waiting.
    let h3 = start_slots("t-pend-none", &reviewer(), &[secret()], None, &up, || Live { role: no_secrets(), allows: vec![], secrets: vec![secret()] });
    assert!(counts("t-pend-none").pending.is_empty());
    assert_eq!(counts("t-pend-none").live, 1);
    assert_eq!(counts("t-pend-none").role, "");
    drop((h, h2, h3));
    assert!(counts("t-pend-new").pending.is_empty(), "no live spawn, nothing pending");
}

#[test]
fn a_shells_pending_follows_its_own_role() {
    let up = upstream("200 OK");
    // the task moved to a role with an API key; the shell started on
    // Reviewer and stays there, so nothing is pending for it.
    let roles = vec![reviewer(), Role { id: "big".into(), name: "Big".into(), secrets: vec!["gh".into(), "oa".into()], ..Default::default() }];
    let task = crate::Task { role: Some("big".into()), sandbox_mode: Some(crate::SandboxMode::Enforce), sandbox_block_keychain: true, ..Default::default() };
    let defs = vec![secret(), api_secret("authorization", "Bearer")];
    let seam = move |key: &str, spawn_role: &str| Some(live_view(key, spawn_role, Some(&task), &roles, defs.clone()));
    let start = |key: &str| {
        let mut d = deps(&up, true);
        d.live = Arc::new(seam.clone());
        start_with(StartArgs {
            task_id: key, role: &reviewer(), secrets: &[secret()], task_allows: &[],
            host_patterns: vec![], allow_all_hosts: true, proxy_port: None, dir: new_spawn_dir().unwrap(),
        }, d).unwrap()
    };
    let shell = shell_key("t-pend-shell", "tab1");
    let _s = start(&shell);
    assert!(counts(&shell).pending.is_empty());
    if crate::sandbox::available() {
        let _a = start("t-pend-shell");
        assert_eq!(counts("t-pend-shell").pending, vec!["oa".to_string()], "the agent follows the task");
    }
}

fn seam_of(role: Role) -> LiveRules { Arc::new(move |_, _| Some(live_of(role.clone()))) }

#[test]
fn a_hold_is_live_and_waits_on_the_whole_role() {
    let h = LiveHold::with("t-hold", seam_of(reviewer()));
    let c = counts("t-hold");
    assert_eq!((c.live, c.pending), (1, vec!["gh".to_string()]));
    assert_eq!(c.role, "rev", "a hold names the role it waits on");
    assert!(c.serving.is_empty(), "a hold serves nothing");
    assert!(!is_brokered("t-hold"), "a hold has no placeholder to protect");
    record_no_secret("t-hold", "example.com");
    clear_events("t-hold");
    assert_eq!(counts("t-hold").no_secret, 0, "a hold does not keep events alive");
    drop(h);
    assert_eq!(counts("t-hold"), BrokerCounts::default());
    // on No secrets a hold is live with nothing waiting.
    let _n = LiveHold::with("t-hold-none", seam_of(no_secrets()));
    let c = counts("t-hold-none");
    assert_eq!((c.live, c.pending.len()), (1, 0));
}

#[test]
fn a_hold_next_to_a_brokered_spawn_makes_its_secrets_pending() {
    let up = upstream("200 OK");
    let h = start_slots("t-hold-mix", &reviewer(), &[secret()], None, &up, || live_of(reviewer()));
    assert!(counts("t-hold-mix").pending.is_empty(), "the brokered spawn serves the role");
    let hold = LiveHold::with("t-hold-mix", seam_of(reviewer()));
    let c = counts("t-hold-mix");
    assert_eq!((c.live, c.pending), (2, vec!["gh".to_string()]));
    assert_eq!(c.serving, vec!["gh".to_string()], "the brokered spawn still uses it");
    drop(hold);
    let c = counts("t-hold-mix");
    assert_eq!((c.live, c.pending.len()), (1, 0));
    drop(h);
}

#[test]
fn role_preview_splits_now_from_restart() {
    let up = upstream("200 OK");
    let defs = vec![secret(), bob(), api_secret("authorization", "Bearer")];
    let big = Role { id: "big".into(), name: "Big".into(), secrets: vec!["gh2".into(), "oa".into()], ..Default::default() };
    assert_eq!(role_preview("t-prev", Some(&big), &defs), RolePreview::default(), "no agent runs");
    let h = start_slots("t-prev", &reviewer(), &[secret()], None, &up, || live_of(reviewer()));
    assert_eq!(role_preview("t-prev", Some(&big), &defs),
        RolePreview { live: 1, now: vec!["gh2".into()], some: vec![], restart: vec!["oa".into()] }, "another login fits, an API key has no slot");
    assert_eq!(role_preview("t-prev", None, &defs), RolePreview { live: 1, ..Default::default() });
    // an agent with no broker serves none of it, the brokered one still
    // uses gh2 from its next request.
    let hold = LiveHold::with("t-prev", seam_of(no_secrets()));
    assert_eq!(role_preview("t-prev", Some(&big), &defs),
        RolePreview { live: 2, now: vec![], some: vec!["gh2".into()], restart: vec!["gh2".into(), "oa".into()] });
    drop((h, hold));
    assert_eq!(role_preview("t-prev", Some(&big), &defs), RolePreview::default());
}

#[test]
fn role_preview_says_what_only_some_agents_or_hosts_use_now() {
    let up = upstream("200 OK");
    let oa = api_secret("authorization", "Bearer");
    // two agents with different slots, a role holding both secrets: each
    // is used now by one agent and waits for the other.
    let both = Role { id: "both".into(), name: "Both".into(), secrets: vec!["gh".into(), "oa".into()], ..Default::default() };
    let defs = vec![secret(), oa.clone()];
    let a = start_slots("t-prev-some", &reviewer(), &[secret()], None, &up, || live_of(reviewer()));
    let dev = Role { id: "dev".into(), name: "Dev".into(), secrets: vec!["oa".into()], ..Default::default() };
    let b = start_slots("t-prev-some", &dev, &[oa], None, &up, || live_of(reviewer()));
    assert_eq!(role_preview("t-prev-some", Some(&both), &defs),
        RolePreview { live: 2, now: vec![], some: vec!["gh".into(), "oa".into()], restart: vec!["gh".into(), "oa".into()] });
    drop((a, b));
    // one agent, a same-shape secret with a host past the slot: used now on
    // the slot's hosts, ghcr.io after a restart.
    let wider = SecretDef { id: "gh3".into(), hosts: vec!["api.github.com".into(), "github.com".into(), "ghcr.io".into()], ..secret() };
    let r = Role { id: "w".into(), name: "W".into(), secrets: vec!["gh3".into()], ..Default::default() };
    let h = start_slots("t-prev-some", &reviewer(), &[secret()], None, &up, || live_of(reviewer()));
    assert_eq!(role_preview("t-prev-some", Some(&r), &[secret(), wider]),
        RolePreview { live: 1, now: vec![], some: vec!["gh3".into()], restart: vec!["gh3".into()] });
    drop(h);
}

#[test]
fn a_task_pause_covers_its_shells_and_a_forgotten_shell_starts_clean() {
    let k = shell_key("t-pause-shells", "tab1");
    set_paused("t-pause-shells", true);
    assert!(counts(&k).paused, "pausing the task pauses its shell");
    set_paused("t-pause-shells", false);
    assert!(!counts(&k).paused);
    // a shell's own pause ends with the shell (Restart, close).
    set_paused(&k, true);
    forget_shell(&k);
    assert!(!counts(&k).paused);
    // archive forgets every shell of the task, and only that task's.
    let other = shell_key("t-pause-other", "tab1");
    set_paused(&k, true);
    set_paused(&other, true);
    forget_task_shells("t-pause-shells");
    assert!(!counts(&k).paused);
    assert!(counts(&other).paused);
    // an agent's key is never a shell's to forget.
    set_paused("t-pause-shells", true);
    forget_shell("t-pause-shells");
    assert!(counts("t-pause-shells").paused);
    set_paused("t-pause-shells", false);
    forget_task_shells("t-pause-other");
}
