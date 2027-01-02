use std::collections::BTreeSet;
use std::net::IpAddr;
use std::time::Instant;

/// Local interface selection, independent of any report policy.
// // 本地网卡选择，与上报策略无关。
#[derive(Debug, Default)]
pub(crate) struct NetworkOptions {
    /// Exact names to include, or automatic selection when empty.
    // // 指定接口名，为空时自动选择。
    pub(crate) interfaces: BTreeSet<String>,
    /// Names to remove after selection.
    // // 选定后排除的接口名。
    pub(crate) exclude_interfaces: BTreeSet<String>,
    /// Optional interface for private address lookup.
    // // 可选的私网地址来源接口。
    pub(crate) private_ip_interface: Option<String>,
    /// Optional private address to verify locally.
    // // 需要在本机核实的指定私网地址。
    pub(crate) private_ip_address: Option<IpAddr>,
}

/// Accepts only RFC 1918 IPv4 or IPv6 unique local addresses.
// // 仅允许 RFC 1918 IPv4 或 IPv6 本地唯一区域地址。
pub(crate) fn private_ip(ip: IpAddr) -> bool {
    match ip {
        IpAddr::V4(ip) => ip.is_private(),
        IpAddr::V6(ip) => ip.is_unique_local(),
    }
}

/// Absolute counters for per-Board interval calculations, never report fields.
// // 供分目标计算区间差值的绝对计数，不进入可上报字段。
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) struct Traffic {
    /// Snapshot sequence within this process.
    // // 进程内快照版本。
    pub(crate) sequence: u64,
    /// Monotonic time of the counter read.
    // // 读取计数时的单调时刻。
    pub(crate) observed: Instant,
    /// Changes on interface replacement or counter rollback.
    // // 接口更换或计数回退时变更的连续区间编号。
    pub(crate) epoch: u64,
    /// Total transmitted bytes, if readable on every selected interface.
    // // 全部所选接口均可读时的累计发送字节数。
    pub(crate) tx_bytes: Option<u128>,
    /// Total received bytes.
    // // 累计接收字节数。
    pub(crate) rx_bytes: Option<u128>,
    /// Total transmit errors.
    // // 累计发送错误次数。
    pub(crate) tx_errors: Option<u128>,
    /// Total receive errors.
    // // 累计接收错误次数。
    pub(crate) rx_errors: Option<u128>,
    /// Whether missing drop counts indicate a failed read on this platform.
    // // 区分当前平台丢弃计数暂时读取失败与始终不支持。
    pub(crate) drops_supported: bool,
    /// Total transmit drops where supported.
    // // 平台支持时的累计发送丢弃数。
    pub(crate) tx_dropped: Option<u128>,
    /// Total receive drops where supported.
    // // 平台支持时的累计接收丢弃数。
    pub(crate) rx_dropped: Option<u128>,
}
