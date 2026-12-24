use std::collections::BTreeSet;
use std::env;
use std::fs;
use std::io;
use std::num::NonZeroU64;
use std::path::PathBuf;

const DEFAULT_INTERVAL_SECS: i64 = 10;

/// Local scheduling settings and per-Board reporting policies.
// // 本地采样调度设置和各 Board 的上报策略。
#[derive(Debug)]
pub(super) struct Config {
    /// Local observation period in whole seconds.
    // // 本地观测周期，单位为整秒。
    pub(super) interval: NonZeroU64,
    /// Targets in TOML declaration order, without credentials.
    // // 按 TOML 声明顺序排列的目标，不含凭证。
    pub(super) boards: Vec<Board>,
}

/// Reporting policy for one Board, without its network credentials.
// // 单个 Board 的上报授权策略，不含网络凭证。
#[derive(Debug)]
pub(super) struct Board {
    /// Period between new reports in whole seconds, at least 60.
    // // 新快照的汇报周期，单位为整秒，最短 60 秒。
    pub(super) report_interval_secs: u64,
    permissions: Permissions,
    whitelist: BTreeSet<String>,
    blacklist: BTreeSet<String>,
}

#[derive(Debug)]
enum Permissions {
    All,
    Default,
    None,
}

impl Board {
    /// Checks whether this Board may receive a locally supported field.
    // // 判断该 Board 能否接收本地支持的字段。
    pub(super) fn allows(&self, key: &str) -> bool {
        let included = match self.permissions {
            Permissions::All => !matches!(key, "system.hostname" | "network.private_ip"),
            Permissions::Default => matches!(
                key,
                "cpu.used_pct" | "mem.used_pct" | "disk.used_pct" | "swap.used_pct"
            ),
            Permissions::None => false,
        };
        (included || self.whitelist.contains(key)) && !self.blacklist.contains(key)
    }

    fn parse(table: &toml::Table) -> Result<Self, &'static str> {
        let report_interval_secs = match table.get("report_interval_secs") {
            None => 300,
            Some(toml::Value::Integer(value @ 60..)) => *value as u64,
            _ => return Err("report_interval_secs 必须为至少 60 秒的整数"),
        };
        let permissions = match table.get("permissions") {
            None => Permissions::Default,
            Some(value) => match value.as_str() {
                Some("all") => Permissions::All,
                Some("default") => Permissions::Default,
                Some("none") => Permissions::None,
                _ => return Err("permissions 必须为 all、default 或 none"),
            },
        };
        Ok(Self {
            report_interval_secs,
            permissions,
            whitelist: field_list(table.get("whitelist"))?,
            blacklist: field_list(table.get("blacklist"))?,
        })
    }
}

fn field_list(value: Option<&toml::Value>) -> Result<BTreeSet<String>, &'static str> {
    let mut fields = BTreeSet::new();
    if let Some(value) = value {
        let error = "权限名单必须是非空键名组成的字符串数组，不能重复或使用通配符";
        for entry in value.as_array().ok_or(error)? {
            let key = entry.as_str().ok_or(error)?;
            if key.trim().is_empty() || key.contains(['*', '?']) || !fields.insert(key.to_owned()) {
                return Err(error);
            }
        }
    }
    Ok(fields)
}

/// Loads the sampling configuration from the selected TOML file.
///
/// # Errors
/// Returns a redacted error for invalid arguments, unreadable files or invalid settings.
// // 从选定的 TOML 文件读取采样配置。
// //
// // # 错误
// // 参数错误、文件不可读或配置无效时返回脱敏错误。
pub(super) fn load() -> Result<Config, String> {
    let mut args = env::args_os().skip(1);
    let explicit = match (args.next(), args.next(), args.next()) {
        (None, None, None) => None,
        (Some(flag), Some(path), None) if flag == "--config" && !path.is_empty() => {
            Some(PathBuf::from(path))
        }
        _ => return Err("用法：miyanosuzu [--config <路径>]".into()),
    };
    load_from(explicit, system_path(), env::current_exe)
}

fn system_path() -> PathBuf {
    let base = if cfg!(windows) {
        env::var_os("ProgramData")
            .map(PathBuf::from)
            .filter(|path| path.is_absolute())
            .unwrap_or_else(|| PathBuf::from(r"C:\ProgramData"))
    } else {
        PathBuf::from("/etc")
    };
    base.join("miyanosuzu").join("config.toml")
}

fn load_from(
    explicit: Option<PathBuf>,
    system: PathBuf,
    executable: impl FnOnce() -> io::Result<PathBuf>,
) -> Result<Config, String> {
    // 只有前两处都未命中才定位可执行文件，启动目录不参与自动查找。
    let portable =
        std::iter::once_with(|| executable().map(|exe| exe.with_file_name("config.toml")));
    let candidates = explicit.into_iter().chain([system]).map(Ok).chain(portable);
    let mut missing = Vec::new();
    for candidate in candidates {
        let path = candidate.map_err(|err| format!("无法定位可执行文件：{err}"))?;
        // 仅缺失时回退，避免掩盖更高优先级配置的权限或格式错误。
        match fs::read_to_string(&path) {
            Ok(source) => {
                return parse(&source).map_err(|err| format!("配置文件 {}：{err}", path.display()));
            }
            Err(err) if err.kind() == io::ErrorKind::NotFound => {
                missing.push(path.display().to_string());
            }
            Err(err) => return Err(format!("无法读取配置文件 {}：{err}", path.display())),
        }
    }
    Err(format!("未找到配置文件，已查找：{}", missing.join("、")))
}

/// Parses local sampling settings without retaining credentials.
///
/// # Errors
/// Returns a redacted error for invalid TOML or sampling settings.
// // 解析本地采样设置，不保留凭证。
// //
// // # 错误
// // TOML 或采样设置无效时返回脱敏错误。
pub(super) fn parse(source: &str) -> Result<Config, &'static str> {
    // TOML 原始错误可能包含密钥所在行，不将其传给日志。
    let table = source
        .parse::<toml::Table>()
        .map_err(|_| "配置文件 TOML 格式错误")?;
    if table
        .get("config_version")
        .and_then(toml::Value::as_integer)
        != Some(1)
    {
        return Err("config_version 必须为整数 1");
    }
    if table.keys().any(|key| {
        !matches!(
            key.as_str(),
            "config_version" | "sample_interval_secs" | "device_uuid" | "boards" | "status_file"
        )
    }) {
        return Err("存在未知的顶层配置项");
    }
    let seconds = table
        .get("sample_interval_secs")
        .map_or(Some(DEFAULT_INTERVAL_SECS), toml::Value::as_integer);
    let interval = seconds
        .and_then(|s| u64::try_from(s).ok())
        .and_then(NonZeroU64::new)
        .ok_or("sample_interval_secs 必须为至少 1 秒的整数")?;

    // 只保留本地采样需要的授权和周期，避免将入口及密钥带入缓存。
    let mut boards = Vec::new();
    if let Some(value) = table.get("boards") {
        let error = "boards 必须是表数组";
        for entry in value.as_array().ok_or(error)? {
            boards.push(Board::parse(entry.as_table().ok_or(error)?)?);
        }
    }
    Ok(Config { interval, boards })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn system_config_uses_the_application_directory() {
        let path = system_path();
        assert!(path.is_absolute());
        assert!(path.ends_with("miyanosuzu/config.toml"));
        #[cfg(unix)]
        assert_eq!(path, PathBuf::from("/etc/miyanosuzu/config.toml"));
    }

    #[test]
    fn searches_in_order_and_stops_at_invalid_files() {
        let dir = env::temp_dir().join(format!("miyanosuzu-config-{}", std::process::id()));
        fs::create_dir(&dir).unwrap();
        let explicit = dir.join("explicit.toml");
        let system = dir.join("system.toml");
        let portable = dir.join("config.toml");
        let load = |path| load_from(path, system.clone(), || Ok(dir.join("miyanosuzu")));
        let configured = || load(Some(explicit.clone()));

        let error = configured().unwrap_err();
        for name in ["explicit.toml", "system.toml", "config.toml"] {
            assert!(error.contains(name));
        }
        let write = |path, seconds| {
            fs::write(
                path,
                format!("config_version = 1\nsample_interval_secs = {seconds}"),
            )
            .unwrap();
        };
        write(&portable, 3);
        assert_eq!(load(None).unwrap().interval.get(), 3);
        assert_eq!(configured().unwrap().interval.get(), 3);
        write(&system, 2);
        assert_eq!(load(None).unwrap().interval.get(), 2);
        assert_eq!(configured().unwrap().interval.get(), 2);
        write(&explicit, 1);
        assert_eq!(configured().unwrap().interval.get(), 1);

        write(&explicit, 0);
        assert!(configured().unwrap_err().contains("explicit.toml"));
        fs::write(&system, [0xff]).unwrap();
        assert!(load(None).unwrap_err().contains("system.toml"));
        fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn reads_local_interval_independently_of_boards() {
        assert_eq!(parse("config_version = 1").unwrap().interval.get(), 10);
        let source =
            "config_version = 1\nsample_interval_secs = 1\n[[boards]]\nreport_interval_secs = 60";
        assert_eq!(parse(source).unwrap().interval.get(), 1);
    }

    #[test]
    fn rejects_invalid_permissions_and_report_periods() {
        for setting in [
            "permissions = 'ALL'",
            "report_interval_secs = 59",
            "report_interval_secs = 60.0",
            "whitelist = ['os.name', 'os.name']",
            "blacklist = ['os.*']",
            "whitelist = true",
        ] {
            assert!(parse(&format!("config_version = 1\n[[boards]]\n{setting}")).is_err());
        }
    }

    #[test]
    fn rejects_invalid_settings_without_echoing_values() {
        for value in ["0", "-1", "1.5", "true", "'10'", "9223372036854775808"] {
            assert!(
                parse(&format!(
                    "config_version = 1\nsample_interval_secs = {value}"
                ))
                .is_err()
            );
        }
        assert!(parse("config_version = 2").is_err());
        assert!(parse("config_version = 1\nsample_interval_sec = 1").is_err());
        let error = parse("config_version = 1\n[[boards]]\npsk_base64 = 'redacted").unwrap_err();
        assert!(!error.contains("redacted"));
    }
}
