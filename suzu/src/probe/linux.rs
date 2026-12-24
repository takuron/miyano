use std::fs;

/// Reads a small kernel table, with no fallback to stale contents.
// // 读取内核的小型统计表，失败时不沿用旧值。
pub(super) fn read(path: &str) -> String {
    fs::read_to_string(path).unwrap_or_default()
}

/// Looks up the first unsigned value following an exact kernel key.
// // 精确匹配内核键名，读取其后的首个无符号数值。
pub(super) fn number(table: &str, key: &str) -> Option<u64> {
    let mut line = table
        .lines()
        .find(|s| s.starts_with(key) && s[key.len()..].starts_with(char::is_whitespace))?
        .split_whitespace();
    line.next()?;
    line.next()?.parse().ok()
}

/// Converts a kernel kB field to bytes, checking the unit and range.
// // 核实单位与范围后将内核 kB 字段换算成字节。
pub(super) fn bytes(table: &str, key: &str) -> Option<u64> {
    let line = table.lines().find_map(|s| s.strip_prefix(key))?;
    line.trim()
        .strip_suffix(" kB")?
        .parse::<u64>()
        .ok()?
        .checked_mul(1024)
}

/// Parsed mount namespace entry shared by cgroup and storage probes.
// // cgroup 与存储采集器共用的挂载命名空间记录。
pub(super) struct Mount<'a> {
    /// Kernel device number.
    // // 内核设备号。
    pub(super) device: &'a str,
    /// Subtree root in the mounted filesystem.
    // // 已挂载的文件系统子树根。
    pub(super) root: &'a str,
    /// Mount point in this process's namespace.
    // // 进程命名空间中的挂载点。
    pub(super) path: &'a str,
    /// Filesystem type.
    // // 文件系统类型。
    pub(super) kind: &'a str,
    /// Mount source, including the underlying device when present.
    // // 挂载来源，存在底层设备时包含其名称。
    pub(super) source: &'a str,
}

/// Parses one mountinfo line, including optional propagation fields.
// // 解析一行 mountinfo，兼容可选的传播属性。
pub(super) fn mount(line: &str) -> Option<Mount<'_>> {
    let (prefix, suffix) = line.split_once(" - ")?;
    let mut p = prefix.split_ascii_whitespace();
    let mut s = suffix.split_ascii_whitespace();
    Some(Mount {
        device: p.nth(2)?,
        root: p.next()?,
        path: p.next()?,
        kind: s.next()?,
        source: s.next()?,
    })
}

/// Decodes kernel path escapes without unescaping a literal backslash twice.
// // 还原内核路径转义，最后还原反斜杠以避免重复解码。
pub(super) fn unescape(path: &str) -> std::path::PathBuf {
    path.replace("\\040", " ")
        .replace("\\011", "\t")
        .replace("\\012", "\n")
        .replace("\\134", "\\")
        .into()
}
