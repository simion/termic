//! This computer's place on the relay (docs/remote.md, Relay). The client
//! itself is `termic_remote::relay`, shared with termic-server; here is what
//! it asks a desktop: whether it is wanted (sharing on and a phone paired,
//! Pro or not: `Node::relay_wanted`), the OS trust store, and how a phone
//! that came through is served.

use std::io;
use std::net::TcpStream;
use std::sync::{Arc, OnceLock};

use termic_remote::relay::{Reader, Relay, RelayHost, Writer};

use crate::dlog;
use crate::peers::Node;

pub(crate) use termic_remote::relay::SERVER;

static RELAY: Relay = Relay::new();

struct Desk(Arc<Node>);

impl RelayHost for Desk {
    fn wanted(&self) -> bool {
        self.0.relay_wanted()
    }
    fn addr(&self) -> String {
        self.0.relay_addr()
    }
    fn version(&self) -> String {
        env!("CARGO_PKG_VERSION").into()
    }
    fn phones(&self) -> usize {
        self.0.phone_count()
    }
    fn tls(&self) -> io::Result<Arc<rustls::ClientConfig>> {
        tls_config()
    }
    fn serve(&self, r: Reader, w: Writer, tcp: TcpStream) {
        let _ = tcp.set_read_timeout(Some(crate::remote_server::IDLE_TIMEOUT));
        crate::remote_server::serve_conn(Box::new(r), Box::new(w), crate::remote_server::Kill::Tcp(tcp), self.0.clone(), crate::remote_server::Via::Relay);
    }
    fn log(&self, line: &str) {
        dlog(line);
    }
}

/// Re-apply the on/off rule. Called when sharing is switched and when a
/// phone's registration changes.
pub(crate) fn kick(node: &Arc<Node>) {
    // Unit tests and the e2e build (CI) pair phones by the dozen: none of
    // them dials the real relay.
    if cfg!(test) || cfg!(feature = "e2e") {
        return;
    }
    let host: Arc<dyn RelayHost> = Arc::new(Desk(node.clone()));
    RELAY.kick(&host);
}

#[cfg(test)]
pub(crate) fn running() -> bool {
    RELAY.running()
}

/// Verified TLS with the OS trust store (as the broker's upstream).
fn tls_config() -> io::Result<Arc<rustls::ClientConfig>> {
    static CFG: OnceLock<Result<Arc<rustls::ClientConfig>, String>> = OnceLock::new();
    CFG.get_or_init(|| {
        use rustls_platform_verifier::BuilderVerifierExt;
        let mut c = rustls::ClientConfig::builder_with_provider(Arc::new(rustls::crypto::aws_lc_rs::default_provider()))
            .with_safe_default_protocol_versions()
            .and_then(|b| b.with_platform_verifier())
            .map_err(|e| e.to_string())?
            .with_no_client_auth();
        c.alpn_protocols = vec![b"http/1.1".to_vec()];
        Ok(Arc::new(c))
    })
    .clone()
    .map_err(io::Error::other)
}
