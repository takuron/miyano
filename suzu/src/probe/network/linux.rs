use super::{Counters, Link, Links, internal};
use std::fs;
use std::path::Path;

fn attribute(path: &Path, key: &str) -> Option<u64> {
    fs::read_to_string(path.join(key)).ok()?.trim().parse().ok()
}

/// Enumerates local links before opening counters on selected interfaces.
// // 先枚举本地链路，只读取选中接口的独立计数器。
pub(super) fn interfaces() -> Option<Links> {
    let root = Path::new("/sys/class/net");
    let mut links = Links::new();
    for entry in fs::read_dir(root).ok()? {
        let entry = entry.ok()?;
        let name = entry.file_name().into_string().ok()?;
        let path = entry.path();
        let index = attribute(&path, "ifindex")?;
        let mut lower = Vec::new();
        for child in fs::read_dir(&path).ok()? {
            if let Some(name) = child.ok()?.file_name().to_str()?.strip_prefix("lower_") {
                lower.push(name.to_owned());
            }
        }
        links.insert(
            name,
            Link {
                identity: index.to_string(),
                lower,
                ..Default::default()
            },
        );
    }
    if let Ok(addrs) = nix::ifaddrs::getifaddrs() {
        for iface in addrs {
            if let (Some(link), Some(addr)) = (links.get_mut(&iface.interface_name), iface.address)
            {
                if let Some(v4) = addr.as_sockaddr_in() {
                    link.addresses.push(v4.ip().into());
                }
                if let Some(v6) = addr.as_sockaddr_in6() {
                    link.addresses.push(v6.ip().into());
                }
            }
        }
    }
    // 物理或虚拟机设备及容器内具有地址的独立出口作为起点。
    for (name, link) in &mut links {
        let path = root.join(name);
        link.external = !internal(name)
            && link.lower.is_empty()
            && !path.join("bridge").exists()
            && !path.join("tun_flags").exists()
            && attribute(&path, "type") == Some(1)
            && (path.join("device").exists()
                || link
                    .addresses
                    .iter()
                    .any(|ip| !ip.is_loopback() && !ip.is_unspecified()));
    }
    // 仅让有外部下层端口的聚合口和网桥参与自动选择。
    loop {
        let parents: Vec<_> = links
            .iter()
            .filter(|(name, link)| {
                !link.external
                    && !internal(name)
                    && (root.join(name).join("bridge").exists()
                        || root.join(name).join("bonding").exists()
                        || root.join(name).join("team").exists())
                    && link
                        .lower
                        .iter()
                        .any(|n| links.get(n).is_some_and(|l| l.external))
            })
            .map(|(n, _)| n.clone())
            .collect();
        if parents.is_empty() {
            break;
        }
        for name in parents {
            if let Some(link) = links.get_mut(&name) {
                link.external = true;
            }
        }
    }
    Some(links)
}

/// Verifies link identity after reading the eight independent sysfs counters.
// // 读取八项独立计数后再次核对接口身份。
pub(super) fn counters(name: &str, link: &Link) -> Option<Counters> {
    let path = Path::new("/sys/class/net").join(name);
    let stats = path.join("statistics");
    let values = [
        "tx_bytes",
        "rx_bytes",
        "tx_packets",
        "rx_packets",
        "tx_errors",
        "rx_errors",
        "tx_dropped",
        "rx_dropped",
    ]
    .map(|k| attribute(&stats, k));
    (attribute(&path, "ifindex")?.to_string() == link.identity).then_some(values)
}
