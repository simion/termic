//! Reaching and being reached: dialling a host by name, and the addresses
//! another device can reach this machine at.

use std::net::{SocketAddr, TcpStream, ToSocketAddrs};
use std::time::Duration;

/// Between one address and the next one starting beside it.
const DIAL_STAGGER: Duration = Duration::from_millis(250);

/// Connect to `host:port`, racing every resolved address instead of
/// trusting the first. The first is usually IPv6, and on a network with a
/// dead v6 route it times out while v4 works, which failed every tunnel
/// the agent opened (Claude reports the 502 as ERR_PROXY_TUNNEL).
pub fn dial(host: &str, port: u16, timeout: Duration) -> std::io::Result<TcpStream> {
    let addrs = (host, port).to_socket_addrs()?;
    dial_addrs(addrs, timeout).map_err(|e| e.unwrap_or_else(|| std::io::Error::other(format!("no addresses for {host}"))))
}

/// Happy-eyeballs-lite: each address starts `DIAL_STAGGER` after the last
/// unless an earlier one already answered. `Err(None)` means no addresses.
/// A loser that connects after the winner sends into a closed channel and
/// its stream drops, so it costs one stray connect, nothing more.
pub fn dial_addrs(addrs: impl IntoIterator<Item = SocketAddr>, timeout: Duration) -> Result<TcpStream, Option<std::io::Error>> {
    let (tx, rx) = std::sync::mpsc::channel();
    let mut last = None;
    for a in addrs {
        let tx = tx.clone();
        std::thread::spawn(move || {
            let _ = tx.send(TcpStream::connect_timeout(&a, timeout));
        });
        match rx.recv_timeout(DIAL_STAGGER) {
            Ok(Ok(s)) => return Ok(s),
            Ok(Err(e)) => last = Some(e),
            Err(_) => {}
        }
    }
    drop(tx);
    for r in rx {
        match r {
            Ok(s) => return Ok(s),
            Err(e) => last = Some(e),
        }
    }
    Err(last)
}

/// An interface only containers and virtual machines on this same computer
/// are behind (Docker's, podman's, libvirt's): no other device can reach its
/// address, and a box running a dozen Docker networks would offer a phone a
/// dozen dead ones. `br0` and the like are real bridges and stay.
pub fn container_interface(name: &str) -> bool {
    let docker_bridge = name.strip_prefix("br-").is_some_and(|h| h.len() == 12 && h.bytes().all(|b| b.is_ascii_hexdigit()));
    docker_bridge || ["docker", "veth", "virbr", "podman", "cni", "flannel", "cali", "lxcbr", "lxdbr"].iter().any(|p| name.starts_with(p))
}

/// Every IPv4 address another device could reach this machine at, best
/// first: private LAN ranges, then CGNAT (Tailscale's 100.64.0.0/10), then
/// anything else that is up. Includes interfaces without multicast (a VPN
/// tunnel); leaves out loopback, link-local and container bridges.
#[cfg(unix)]
pub fn reachable_addrs() -> Vec<std::net::Ipv4Addr> {
    use std::net::Ipv4Addr;
    let mut all: Vec<Ipv4Addr> = Vec::new();
    // SAFETY: getifaddrs fills a list we read and free once; each name is a
    // NUL-terminated string that lives as long as the list.
    unsafe {
        let mut head: *mut libc::ifaddrs = std::ptr::null_mut();
        if libc::getifaddrs(&mut head) == 0 {
            let mut cur = head;
            while !cur.is_null() {
                let ifa = &*cur;
                cur = ifa.ifa_next;
                if ifa.ifa_addr.is_null() || (*ifa.ifa_addr).sa_family as i32 != libc::AF_INET {
                    continue;
                }
                if ifa.ifa_flags & libc::IFF_UP as u32 == 0 || ifa.ifa_flags & libc::IFF_LOOPBACK as u32 != 0 {
                    continue;
                }
                if !ifa.ifa_name.is_null() && container_interface(&std::ffi::CStr::from_ptr(ifa.ifa_name).to_string_lossy()) {
                    continue;
                }
                let sin = &*(ifa.ifa_addr as *const libc::sockaddr_in);
                let ip = Ipv4Addr::from(u32::from_be(sin.sin_addr.s_addr));
                if !all.contains(&ip) {
                    all.push(ip);
                }
            }
            libc::freeifaddrs(head);
        }
    }
    rank(all)
}

/// `reachable_addrs`' order, and what it leaves out by address alone.
pub fn rank(mut all: Vec<std::net::Ipv4Addr>) -> Vec<std::net::Ipv4Addr> {
    all.retain(|ip| !ip.is_loopback() && !ip.is_unspecified() && !ip.is_link_local());
    all.sort_by_key(|ip| {
        let o = ip.octets();
        if ip.is_private() {
            0
        } else if o[0] == 100 && (64..128).contains(&o[1]) {
            1
        } else {
            2
        }
    });
    all
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn container_bridges_are_told_from_real_ones() {
        for n in ["docker0", "br-0123456789ab", "veth1a2b3c", "virbr0", "podman1"] {
            assert!(container_interface(n), "{n}");
        }
        for n in ["eth0", "wlp2s0", "br0", "br-lan", "tailscale0", "wg0", "en0"] {
            assert!(!container_interface(n), "{n}");
        }
    }

    #[test]
    fn a_lan_address_comes_before_a_vpns_and_a_public_one() {
        let ip = |s: &str| s.parse().unwrap();
        assert_eq!(
            rank(vec![ip("203.0.113.9"), ip("169.254.1.1"), ip("100.100.0.3"), ip("127.0.0.1"), ip("192.168.1.20")]),
            vec![ip("192.168.1.20"), ip("100.100.0.3"), ip("203.0.113.9")]
        );
    }

    #[test]
    fn dialing_skips_a_dead_address_and_says_when_there_is_none() {
        let l = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let live = l.local_addr().unwrap();
        let gone = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let closed = gone.local_addr().unwrap();
        drop(gone);
        assert_eq!(dial_addrs([closed, live], Duration::from_secs(5)).unwrap().peer_addr().unwrap(), live);
        assert!(dial_addrs([closed], Duration::from_secs(1)).unwrap_err().is_some());
        assert!(dial_addrs([], Duration::from_secs(1)).unwrap_err().is_none());
    }
}
