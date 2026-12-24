use std::collections::BTreeSet;
use std::num::NonZeroU64;

use crate::report::{Policy, Template};

const DEFAULT_INTERVAL_SECS: i64 = 10;

/// Local scheduling settings and per-Board reporting policies.
// // 本地采样调度设置和各 Board 的上报策略。
#[derive(Debug)]
pub(crate) struct Config {
    /// Enables local snapshot output only when requested on the command line.
    // // 仅在命令行显式请求时启用本地快照输出。
    pub(crate) sample_debug: bool,
    /// Local observation period in whole seconds.
    // // 本地观测周期，单位为整秒。
    pub(crate) interval: NonZeroU64,
    /// Local network selection shared by all samples.
    // // 所有本地采样共用的网络范围。
    pub(crate) network: crate::data::NetworkOptions,
    /// Targets in TOML declaration order, without credentials.
    // // 按 TOML 声明顺序排列的目标，不含凭证。
    pub(crate) boards: Vec<BoardSettings>,
}

/// Reporting policy for one Board, without its network credentials.
// // 单个 Board 的上报授权策略，不含网络凭证。
#[derive(Debug)]
pub(crate) struct BoardSettings {
    /// Period between new reports in whole seconds, at least 60.
    // // 新快照的汇报周期，单位为整秒，最短 60 秒。
    pub(crate) report_interval: NonZeroU64,
    /// Field selection rules for this Board only.
    // // 仅适用于该 Board 的字段筛选规则。
    pub(crate) policy: Policy,
}

impl BoardSettings {
    fn parse(table: &toml::Table) -> Result<Self, &'static str> {
        let report_interval = interval(table, "report_interval_secs", 300, 60)
            .ok_or("report_interval_secs must be an integer of at least 60 seconds")?;
        let permissions = match table.get("permissions") {
            None => Template::Default,
            Some(value) => match value.as_str() {
                Some("all") => Template::All,
                Some("default") => Template::Default,
                Some("none") => Template::None,
                _ => return Err("permissions must be all, default, or none"),
            },
        };
        Ok(Self {
            report_interval,
            policy: Policy::new(
                permissions,
                field_list(table.get("whitelist"))?,
                field_list(table.get("blacklist"))?,
            ),
        })
    }
}

fn interval(table: &toml::Table, key: &str, default: i64, minimum: u64) -> Option<NonZeroU64> {
    let seconds = table
        .get(key)
        .map_or(Some(default), toml::Value::as_integer)?;
    NonZeroU64::new(u64::try_from(seconds).ok()?).filter(|s| s.get() >= minimum)
}

fn field_list(value: Option<&toml::Value>) -> Result<BTreeSet<String>, &'static str> {
    let mut fields = BTreeSet::new();
    if let Some(value) = value {
        let error = "Each permission list must be an array of unique, nonempty field names without wildcards";
        for entry in value.as_array().ok_or(error)? {
            let key = entry.as_str().ok_or(error)?;
            if key.trim().is_empty() || key.contains(['*', '?']) || !fields.insert(key.to_owned()) {
                return Err(error);
            }
        }
    }
    Ok(fields)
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
        .map_err(|_| "Invalid TOML syntax")?;
    if table
        .get("config_version")
        .and_then(toml::Value::as_integer)
        != Some(1)
    {
        return Err("config_version must be the integer 1");
    }
    if table.keys().any(|key| {
        !matches!(
            key.as_str(),
            "config_version"
                | "sample_interval_secs"
                | "device_uuid"
                | "boards"
                | "status_file"
                | "network"
        )
    }) {
        return Err("Unknown top-level configuration key");
    }
    let interval = interval(&table, "sample_interval_secs", DEFAULT_INTERVAL_SECS, 1)
        .ok_or("sample_interval_secs must be a positive integer in seconds")?;

    // 只保留上报策略和周期，避免将入口及密钥带入缓存。
    let mut boards = Vec::new();
    if let Some(value) = table.get("boards") {
        let error = "boards must be an array of tables";
        for entry in value.as_array().ok_or(error)? {
            boards.push(BoardSettings::parse(entry.as_table().ok_or(error)?)?);
        }
    }
    Ok(Config {
        sample_debug: false,
        interval,
        boards,
        network: super::network::parse(table.get("network"))?,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reads_local_interval_independently_of_boards() {
        assert_eq!(parse("config_version = 1").unwrap().interval.get(), 10);
        let source =
            "config_version = 1\nsample_interval_secs = 1\n[[boards]]\nreport_interval_secs = 60";
        let config = parse(source).unwrap();
        assert_eq!(config.interval.get(), 1);
        assert_eq!(config.boards[0].report_interval.get(), 60);
        assert_eq!(
            parse("config_version = 1\n[[boards]]").unwrap().boards[0]
                .report_interval
                .get(),
            300
        );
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
