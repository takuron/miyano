use crate::data::Snapshot;
use std::io::{self, BufWriter, Write};
use std::time::Duration;

/// Prints all published fields verbatim, followed by raw network counters.
///
/// # Errors
/// Returns the first output or flush error.
// // 原样输出所有已发布的字段，随后单列网络累计计数。
// //
// // # 错误
// // 返回首次写入或刷新失败的错误。
pub(crate) fn write_snapshot(
    writer: impl Write,
    elapsed: Duration,
    snapshot: &Snapshot,
) -> io::Result<()> {
    let mut out = BufWriter::new(writer);
    writeln!(
        out,
        "=== Suzu +{}s | {} fields ===",
        elapsed.as_secs(),
        snapshot.fields().len()
    )?;
    writeln!(out, "status = {}", snapshot.status as u8)?;
    for (&key, value) in snapshot.fields() {
        writeln!(out, "{key} = {value}")?;
    }

    // 网卡绝对读数只用于本地差分，与各目标的区间统计分开显示。
    if let Some(traffic) = &snapshot.traffic {
        writeln!(
            out,
            "--- Network totals | snapshot {} | epoch {} ---",
            traffic.sequence, traffic.epoch
        )?;
        for (key, value) in [
            ("tx_bytes", traffic.tx_bytes),
            ("rx_bytes", traffic.rx_bytes),
            ("tx_errors", traffic.tx_errors),
            ("rx_errors", traffic.rx_errors),
            ("tx_dropped", traffic.tx_dropped),
            ("rx_dropped", traffic.rx_dropped),
        ] {
            if let Some(value) = value {
                writeln!(out, "traffic.{key} = {value}")?;
            }
        }
    }
    writeln!(out)?;
    out.flush()
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::data::Traffic;
    use std::time::Instant;

    #[test]
    fn prints_all_fields_verbatim_and_separates_network_totals() {
        let mut snapshot = Snapshot::default();
        snapshot.field("system.hostname", Some("test-host".into()));
        snapshot.field("network.private_ip", Some("10.0.0.1".into()));
        snapshot.field("cpu.used_pct", Some("0".into()));
        snapshot.traffic = Some(Traffic {
            sequence: 2,
            observed: Instant::now(),
            epoch: 1,
            tx_bytes: Some(u128::MAX),
            rx_bytes: Some(0),
            tx_errors: None,
            rx_errors: None,
            drops_supported: false,
            tx_dropped: None,
            rx_dropped: None,
        });
        let mut bytes = Vec::new();
        write_snapshot(&mut bytes, Duration::from_secs(7), &snapshot).unwrap();
        let output = String::from_utf8(bytes).unwrap();
        assert!(output.starts_with("=== Suzu +7s | 3 fields ===\n"));
        assert!(output.contains("cpu.used_pct = 0\n"));
        assert!(output.contains("system.hostname = test-host\n"));
        assert!(output.contains("network.private_ip = 10.0.0.1\n"));
        assert!(output.contains("--- Network totals | snapshot 2 | epoch 1 ---\n"));
        assert!(output.contains(&format!("traffic.tx_bytes = {}", u128::MAX)));
        assert!(output.contains("traffic.rx_bytes = 0\n"));
        assert!(!output.contains("tx_errors"));
        assert!(!output.contains("net.tx_bytes"));
        assert_eq!(snapshot.fields()["system.hostname"].as_ref(), "test-host");
    }
}
