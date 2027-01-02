#[cfg(target_os = "linux")]
mod linux;
#[cfg(target_os = "linux")]
use linux::{counters, interfaces};

use crate::data::{NetworkOptions, Snapshot, Traffic, private_ip, rate};
use std::collections::{BTreeMap, BTreeSet};
use std::net::IpAddr;
use std::time::Instant;

// 每对计数按先发后收排列，依次为字节、包、错误、丢弃。
type Counters = [Option<u64>; 8];
type Readings = BTreeMap<(String, String), Counters>;

#[derive(Default)]
struct Link {
    identity: String,
    addresses: Vec<IpAddr>,
    lower: Vec<String>,
    external: bool,
    #[cfg(not(target_os = "linux"))]
    counters: Counters,
}
type Links = BTreeMap<String, Link>;

fn internal(name: &str) -> bool {
    let lower = name.to_ascii_lowercase();
    matches!(lower.as_str(), "lo" | "lo0")
        || [
            "loopback",
            "veth",
            "docker",
            "virbr",
            "vnet",
            "cni",
            "flannel",
            "cali",
            "tun",
            "utun",
            "tap",
            "tailscale",
            "wg",
            "vpn",
            "wireguard",
            "zerotier",
            "awdl",
            "llw",
            "ipsec",
            "gif",
            "stf",
            "vxlan",
            "gre",
            "sit",
            "ip6tnl",
        ]
        .iter()
        .any(|prefix| lower.starts_with(prefix))
}

#[cfg(not(target_os = "linux"))]
fn interfaces() -> Option<Links> {
    let networks = sysinfo::Networks::new_with_refreshed_list().ok()?;
    let mut links = Links::new();
    for (name, iface) in &networks {
        let name = name.to_str()?;
        let addresses = iface
            .ip_networks()
            .iter()
            .map(|a| a.addr)
            .collect::<Vec<_>>();
        let external = !internal(name)
            && addresses
                .iter()
                .any(|ip| !ip.is_loopback() && !ip.is_unspecified());
        links.insert(
            name.into(),
            Link {
                identity: iface.mac_address().to_string(),
                addresses,
                external,
                counters: [
                    Some(iface.total_transmitted()),
                    Some(iface.total_received()),
                    Some(iface.total_packets_transmitted()),
                    Some(iface.total_packets_received()),
                    Some(iface.total_errors_on_transmitted()),
                    Some(iface.total_errors_on_received()),
                    None,
                    None,
                ],
                ..Default::default()
            },
        );
    }
    Some(links)
}

#[cfg(not(target_os = "linux"))]
fn counters(_: &str, link: &Link) -> Option<Counters> {
    Some(link.counters)
}

fn selected<'a>(options: &NetworkOptions, links: &'a Links) -> BTreeSet<&'a str> {
    let mut names: BTreeSet<_> = links
        .iter()
        .filter_map(|(name, link)| {
            let include = if options.interfaces.is_empty() {
                link.external
            } else {
                options.interfaces.contains(name)
            };
            (include && !options.exclude_interfaces.contains(name)).then_some(name.as_str())
        })
        .collect();
    // 遍历所有下层端口，跳过未被点名的中间层也能去重。
    let mut pending: Vec<_> = names.iter().copied().collect();
    let mut seen = BTreeSet::new();
    while let Some(name) = pending.pop() {
        if seen.insert(name)
            && let Some(link) = links.get(name)
        {
            for lower in &link.lower {
                names.remove(lower.as_str());
                pending.push(lower);
            }
        }
    }
    names
}

/// Lists interface names and the effective selection without addresses.
// // 列出网卡及实际选择结果，不包含地址。
pub(crate) fn list_interfaces(options: &NetworkOptions) -> Option<Vec<(String, bool)>> {
    let links = interfaces()?;
    let names = selected(options, &links);
    Some(
        links
            .keys()
            .map(|name| (name.clone(), names.contains(name.as_str())))
            .collect(),
    )
}

fn address(options: &NetworkOptions, links: &Links, names: &BTreeSet<&str>) -> Option<String> {
    let mut candidates = BTreeSet::new();
    for (name, link) in links {
        if let Some(interface) = &options.private_ip_interface {
            if interface != name {
                continue;
            }
        } else if options.private_ip_address.is_none() && !names.contains(name.as_str()) {
            continue;
        }
        for &ip in &link.addresses {
            if private_ip(ip) && options.private_ip_address.is_none_or(|target| target == ip) {
                candidates.insert(ip);
            }
        }
    }
    if candidates.len() != 1 {
        return None;
    }
    candidates.first().map(ToString::to_string)
}

/// Maintains bounded per-interface history and a shared continuity marker.
// // 保存有限的各接口历史读数和共用连续区间编号。
pub(super) struct Network {
    options: NetworkOptions,
    last_valid: Readings,
    last_rates: Option<(Instant, [Option<u128>; 4])>,
    epoch: u64,
}

impl Network {
    /// Starts with no previous counters.
    // // 初始化时没有历史计数。
    pub(super) fn new(options: NetworkOptions) -> Self {
        Self {
            options,
            last_valid: Readings::new(),
            last_rates: None,
            epoch: 0,
        }
    }

    /// Samples addresses, raw counters and adjacent-observation rates.
    // // 采集地址、原始计数和相邻观测的速率。
    pub(super) fn sample(&mut self, out: &mut Snapshot, sequence: u64) {
        let Some(links) = interfaces() else {
            self.last_rates = None;
            return;
        };
        let names = selected(&self.options, &links);
        out.field("network.private_ip", address(&self.options, &links, &names));
        let mut readings = Readings::new();
        for name in names {
            let link = &links[name];
            let Some(values) = counters(name, link) else {
                self.last_rates = None;
                return;
            };
            readings.insert((name.to_owned(), link.identity.clone()), values);
        }
        self.update(out, readings, sequence, Instant::now());
    }

    fn update(&mut self, out: &mut Snapshot, mut readings: Readings, sequence: u64, now: Instant) {
        // 先逐接口检查回退，避免其他网卡的增长掩盖重置。
        let reset = self.last_valid.keys().ne(readings.keys())
            || readings.iter().any(|(id, new)| {
                new.iter()
                    .zip(&self.last_valid[id])
                    .any(|(n, p)| matches!((n, p), (Some(n), Some(p)) if n < p))
            });
        if reset {
            self.epoch = self.epoch.wrapping_add(1);
            self.last_rates = None;
            self.last_valid.clear();
        }
        if readings.is_empty() {
            return;
        }
        let mut totals = [Some(0u128); 8];
        for (id, values) in &mut readings {
            for (i, n) in values.iter_mut().enumerate() {
                totals[i] = totals[i].and_then(|sum| sum.checked_add((*n)?.into()));
                // 缺项只为后续的回退检查保留旧基线，绝不将旧值填入当前快照。
                if n.is_none() {
                    *n = self.last_valid.get(id).and_then(|old| old[i]);
                }
            }
        }
        self.last_valid = readings;
        let [
            tx_bytes,
            rx_bytes,
            tx_packets,
            rx_packets,
            tx_errors,
            rx_errors,
            tx_dropped,
            rx_dropped,
        ] = totals;
        out.traffic = Some(Traffic {
            sequence,
            observed: now,
            epoch: self.epoch,
            drops_supported: cfg!(target_os = "linux"),
            tx_bytes,
            rx_bytes,
            tx_errors,
            rx_errors,
            tx_dropped,
            rx_dropped,
        });
        let current = [tx_bytes, rx_bytes, tx_packets, rx_packets];
        if let Some((then, old)) = self.last_rates.replace((now, current)) {
            for (i, key) in [
                "net.tx_bytes_per_s",
                "net.rx_bytes_per_s",
                "net.tx_packets_per_s",
                "net.rx_packets_per_s",
            ]
            .into_iter()
            .enumerate()
            {
                if let (Some(new), Some(old)) = (current[i], old[i])
                    && let Some(delta) = new.checked_sub(old)
                {
                    out.field(key, rate(delta, now.duration_since(then)));
                }
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::Duration;
    #[test]
    fn exact_filters_deduplicate_and_address_must_be_unique() {
        let link = |ip: &str, lower: &str| Link {
            external: true,
            addresses: vec![ip.parse().unwrap()],
            lower: vec![lower.into()],
            ..Default::default()
        };
        let links = Links::from([
            ("br".into(), link("10.1.0.1", "bond")),
            ("bond".into(), link("10.1.0.1", "a")),
            ("a".into(), link("10.1.0.1", "")),
            ("b".into(), link("fd00::1", "")),
        ]);
        let mut opts = NetworkOptions::default();
        let names = selected(&opts, &links);
        assert_eq!(names, BTreeSet::from(["br", "b"]));
        assert_eq!(address(&opts, &links, &names), None);
        opts.interfaces = ["br".into(), "a".into(), "missing".into()].into();
        assert_eq!(selected(&opts, &links), BTreeSet::from(["br"]));
        opts.exclude_interfaces.insert("br".into());
        assert_eq!(selected(&opts, &links), BTreeSet::from(["a"]));
        opts.private_ip_interface = Some("b".into());
        assert_eq!(address(&opts, &links, &names).as_deref(), Some("fd00::1"));
        opts.private_ip_address = Some("10.1.0.1".parse().unwrap());
        assert_eq!(address(&opts, &links, &names), None);
    }
    #[test]
    fn missing_counter_does_not_fill_in_a_zero_or_reset_another_rate() {
        let mut net = Network::new(NetworkOptions::default());
        let start = Instant::now();
        let mut read = |seq, errors| {
            let mut out = Snapshot::default();
            let mut values = [Some(seq); 8];
            values[4] = errors;
            let readings = Readings::from([(("a".into(), "1".into()), values)]);
            net.update(&mut out, readings, seq, start + Duration::from_secs(seq));
            out
        };
        let old = read(1, Some(10)).traffic.unwrap();
        let missing = read(2, None);
        assert_eq!(missing.traffic.unwrap().tx_errors, None);
        assert_eq!(&*missing.fields()["net.tx_bytes_per_s"], "1");
        let next = read(3, Some(12)).traffic.unwrap();
        assert_eq!(old.epoch, next.epoch);
        assert_eq!(next.tx_errors, Some(12));
    }

    #[test]
    fn tracks_resets_missing_values_and_interface_replacement() {
        let mut net = Network::new(NetworkOptions::default());
        let start = Instant::now();
        let mut read = |seq, id: &str, a, b| {
            let mut out = Snapshot::default();
            let readings = Readings::from([
                (("a".into(), id.into()), [a; 8]),
                (("b".into(), "2".into()), [Some(b); 8]),
            ]);
            net.update(
                &mut out,
                readings,
                seq,
                start + Duration::from_secs(seq * 2),
            );
            out
        };
        let first = read(1, "1", Some(10), 10);
        assert!(first.fields().is_empty());
        let second = read(2, "1", Some(11), 14);
        assert_eq!(second.fields()["net.tx_bytes_per_s"].as_ref(), "2.5");
        assert_eq!(second.traffic.unwrap().tx_bytes, Some(25));
        assert!(!second.fields().contains_key("net.tx_bytes"));
        let missing = read(3, "1", None, 15);
        assert_eq!(missing.traffic.unwrap().tx_bytes, None);
        assert_eq!(
            missing.traffic.unwrap().epoch,
            second.traffic.unwrap().epoch
        );
        let reset = read(4, "1", Some(1), 100);
        assert_ne!(reset.traffic.unwrap().epoch, second.traffic.unwrap().epoch);
        assert!(reset.fields().is_empty());
        let changed = read(5, "3", Some(u64::MAX), 100);
        assert!(changed.fields().is_empty());
        assert_eq!(
            changed.traffic.unwrap().tx_bytes,
            Some(u64::MAX as u128 + 100)
        );
        assert_eq!(
            &*read(6, "3", Some(u64::MAX), 100).fields()["net.rx_packets_per_s"],
            "0"
        );
    }
}
