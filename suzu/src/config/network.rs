use crate::data::{NetworkOptions, private_ip};
use std::collections::BTreeSet;

/// Parses local interface filters without enumerating devices at startup.
///
/// # Errors
/// Returns a redacted error for invalid selectors or unknown keys.
// // 解析本地接口筛选设置，不要求接口在启动时已存在。
// //
// // # 错误
// // 选择条件无效或键名未知时返回脱敏错误。
pub(super) fn parse(value: Option<&toml::Value>) -> Result<NetworkOptions, &'static str> {
    let Some(value) = value else {
        return Ok(NetworkOptions::default());
    };
    let table = value.as_table().ok_or("network must be a table")?;
    if table.keys().any(|k| {
        !matches!(
            k.as_str(),
            "interfaces" | "exclude_interfaces" | "private_ip_interface" | "private_ip_address"
        )
    }) {
        return Err("Unknown key in [network]");
    }
    let list = |key: &str| {
        let mut names = BTreeSet::new();
        let error = "Each interface list must be an array of unique, nonempty interface names";
        if let Some(value) = table.get(key) {
            for item in value.as_array().ok_or(error)? {
                let name = item.as_str().ok_or(error)?;
                if name.trim().is_empty() || !names.insert(name.to_owned()) {
                    return Err(error);
                }
            }
        }
        Ok(names)
    };
    let selector = |key: &str| {
        table
            .get(key)
            .map(|v| {
                v.as_str()
                    .ok_or("private_ip_address and private_ip_interface must be strings")
            })
            .transpose()
            .map(|v| v.filter(|s| !s.is_empty()))
    };
    let interface = selector("private_ip_interface")?;
    if interface.is_some_and(|s| s.trim().is_empty()) {
        return Err("private_ip_interface cannot contain only whitespace");
    }
    let address = selector("private_ip_address")?
        .map(|s| {
            s.parse()
                .ok()
                .filter(|ip| private_ip(*ip))
                .ok_or("private_ip_address must be a single RFC 1918 IPv4 address or IPv6 ULA")
        })
        .transpose()?;
    Ok(NetworkOptions {
        interfaces: list("interfaces")?,
        exclude_interfaces: list("exclude_interfaces")?,
        private_ip_interface: interface.map(str::to_owned),
        private_ip_address: address,
    })
}

#[cfg(test)]
mod tests {
    use super::super::settings::parse;

    #[test]
    fn validates_filters_and_private_ranges() {
        let parse_net = |settings: &str| parse(&format!("config_version=1\n[network]\n{settings}"));
        for bad in [
            "foo=1",
            "interfaces=['x','x']",
            "exclude_interfaces=[' ']",
            "private_ip_address='127.0.0.1'",
            "private_ip_address='fe80::1'",
            "private_ip_address='192.168.0.1/24'",
            "private_ip_interface=3",
        ] {
            assert!(parse_net(bad).is_err());
        }
        for ip in ["10.1.0.1", "172.31.0.1", "192.168.0.1", "fd00::5"] {
            let opts = parse_net(&format!("interfaces=['test']\nprivate_ip_address='{ip}'"))
                .unwrap()
                .network;
            assert!(opts.interfaces.contains("test"));
            assert_eq!(opts.private_ip_address.unwrap().to_string(), ip);
        }
        assert!(parse(include_str!("../../docs/assets/config.example.toml")).is_ok());
    }
}
