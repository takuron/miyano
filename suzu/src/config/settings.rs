use base64::{Engine, engine::general_purpose::STANDARD};
use ring::hmac;
use std::collections::BTreeSet;
use std::num::NonZeroU64;
use std::path::PathBuf;
use uuid::Uuid;

use crate::report::{Policy, Template};

const DEFAULT_INTERVAL_SECS: i64 = 10;

/// Local scheduling settings and per-Board reporting policies.
// // 本地采样调度设置和各 Board 的上报策略。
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
    /// Optional status.json path resolved relative to the configuration file.
    // // 可选的 status.json 路径，相对于配置文件解析。
    pub(crate) status_file: Option<PathBuf>,
    /// Targets in TOML declaration order.
    // // 按 TOML 声明顺序排列的目标。
    pub(crate) boards: Vec<BoardSettings>,
}

/// Reporting policy for one Board.
// // 单个 Board 的上报授权策略。
pub(crate) struct BoardSettings {
    /// Private connection parameters for the reporting task.
    // // 汇报任务专用连接参数。
    pub(crate) endpoint: Endpoint,
    /// Period between new reports in whole seconds, at least 60.
    // // 新快照的汇报周期，单位为整秒，最短 60 秒。
    pub(crate) report_interval: NonZeroU64,
    /// Field selection rules for this Board only.
    // // 仅适用于该 Board 的字段筛选规则。
    pub(crate) policy: Policy,
}

/// Private parameters owned by a single reporting task.
// // 单个汇报任务独享的连接参数。
pub(crate) struct Endpoint {
    /// Normalized parent URL ending in a slash.
    // // 以斜杠结尾的规范化父入口。
    pub(crate) base: String,
    /// Registered device identity.
    // // 已登记的设备标识。
    pub(crate) uuid: Uuid,
    /// Reusable HMAC key for signing and verification.
    // // 用于签名与验签的可复用 HMAC 密钥。
    pub(crate) key: hmac::Key,
    /// Prefer WebSocket when enabled.
    // // 启用时优先使用 WebSocket。
    pub(crate) websocket: bool,
    /// Command-line transport debugging override.
    // // 命令行传输调试开关。
    pub(crate) insecure: bool,
    /// Deadline per attempt in seconds.
    // // 每次尝试的期限，单位秒。
    pub(crate) timeout: u64,
}

fn parent_url(raw: &str, insecure: bool) -> Option<String> {
    // URL 库会消除点段，必须先检查原始路径。
    let (scheme, tail) = raw.split_once("://")?;
    let (authority, path) = tail.split_once('/')?;
    if !(scheme == "https" || insecure && scheme == "http")
        || authority.is_empty()
        || authority.contains('@')
        || raw.contains(['?', '#', '\\'])
        || raw.chars().any(|c| c.is_control() || c.is_whitespace())
        || path
            .strip_suffix('/')
            .unwrap_or(path)
            .split('/')
            .any(|part| {
                let segment = part.to_ascii_lowercase().replace("%2e", ".");
                matches!(segment.as_str(), "" | "." | "..")
                    || segment.contains("%2f")
                    || segment.contains("%5c")
            })
    {
        return None;
    }
    let url = reqwest::Url::parse(raw).ok()?;
    Some(format!("{}/", url.as_str().trim_end_matches('/')))
}

impl BoardSettings {
    fn parse(
        table: &toml::Table,
        uuid: Uuid,
        insecure: bool,
        keys: &mut BTreeSet<[u8; 32]>,
    ) -> Result<Self, &'static str> {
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
        if table.keys().any(|k| {
            !matches!(
                k.as_str(),
                "name"
                    | "base_url"
                    | "psk_base64"
                    | "use_websocket"
                    | "ack_timeout_secs"
                    | "report_interval_secs"
                    | "permissions"
                    | "whitelist"
                    | "blacklist"
            )
        }) {
            return Err("Unknown Board setting");
        }
        let base = table
            .get("base_url")
            .and_then(toml::Value::as_str)
            .and_then(|s| parent_url(s, insecure))
            .ok_or("Invalid base_url (expected an HTTPS parent URL)")?;
        let key: [u8; 32] = table
            .get("psk_base64")
            .and_then(toml::Value::as_str)
            .and_then(|s| STANDARD.decode(s).ok())
            .and_then(|v| v.try_into().ok())
            .ok_or("psk_base64 must encode 32 bytes")?;
        if !keys.insert(key) {
            return Err("Duplicate Board endpoint or PSK");
        }
        let websocket = table
            .get("use_websocket")
            .map_or(Some(true), toml::Value::as_bool)
            .ok_or("use_websocket must be a boolean")?;
        let timeout = interval(table, "ack_timeout_secs", 30, 30)
            .filter(|v| {
                std::time::Instant::now()
                    .checked_add(std::time::Duration::from_secs(v.get() * 2))
                    .is_some()
            })
            .ok_or("ack_timeout_secs must be at least 30")?
            .get();
        Ok(Self {
            endpoint: Endpoint {
                base,
                key: hmac::Key::new(hmac::HMAC_SHA256, &key),
                uuid,
                websocket,
                insecure,
                timeout,
            },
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

fn status_file(value: Option<&toml::Value>) -> Result<Option<PathBuf>, &'static str> {
    let Some(value) = value else { return Ok(None) };
    let table = value.as_table().ok_or("status_file must be a table")?;
    if table
        .keys()
        .any(|key| !matches!(key.as_str(), "enabled" | "directory"))
    {
        return Err("Unknown status_file setting");
    }
    let enabled = table
        .get("enabled")
        .map_or(Some(false), toml::Value::as_bool)
        .ok_or("status_file.enabled must be a boolean")?;
    let directory = table
        .get("directory")
        .map_or(Some(""), toml::Value::as_str)
        .ok_or("status_file.directory must be a string")?;
    if !enabled {
        return Ok(None);
    }
    if directory.trim().is_empty() || directory.contains('\0') {
        return Err("A valid status_file.directory is required when enabled");
    }
    Ok(Some(PathBuf::from(directory).join("status.json")))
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

/// Parses test settings with secure defaults.
// // 使用安全默认值解析测试配置。
#[cfg(test)]
pub(super) fn parse(source: &str) -> Result<Config, &'static str> {
    parse_with_transport(source, false)
}

/// Parses sampling and reporting settings.
///
/// # Errors
/// Returns a redacted error for invalid TOML or sampling settings.
// // 解析采样和上报设置。
// //
// // # 错误
// // TOML 或采样设置无效时返回脱敏错误。
pub(super) fn parse_with_transport(source: &str, insecure: bool) -> Result<Config, &'static str> {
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

    let mut names = BTreeSet::new();
    // 原始密钥只在配置解析期间用于跨目标查重。
    let mut keys = BTreeSet::new();
    let mut boards = Vec::new();
    if let Some(value) = table.get("boards") {
        let error = "boards must be an array of tables";
        for entry in value.as_array().ok_or(error)? {
            let id = table
                .get("device_uuid")
                .and_then(toml::Value::as_str)
                .ok_or("Missing device_uuid")?;
            let uuid = Uuid::parse_str(id)
                .ok()
                .filter(|u| u.to_string() == id)
                .ok_or("Invalid device_uuid")?;
            let fields = entry.as_table().ok_or(error)?;
            if let Some(value) = fields.get("name") {
                let name = value.as_str().ok_or("Invalid Board name")?;
                if name.is_empty()
                    || !name
                        .bytes()
                        .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_'))
                    || !names.insert(name)
                {
                    return Err("Invalid or duplicate Board name");
                }
            }
            let board = BoardSettings::parse(fields, uuid, insecure, &mut keys)?;
            if boards
                .iter()
                .any(|b: &BoardSettings| b.endpoint.base == board.endpoint.base)
            {
                return Err("Duplicate Board endpoint or PSK");
            }
            boards.push(board);
        }
    }
    Ok(Config {
        sample_debug: false,
        status_file: status_file(table.get("status_file"))?,
        interval,
        boards,
        network: super::network::parse(table.get("network"))?,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    const TARGET: &str = "config_version=1\ndevice_uuid='00112233-4455-4677-8899-aabbccddeeff'\n[[boards]]\nbase_url='https://example.invalid/test'\npsk_base64='AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8='";

    fn check_defaults(config: &Config) {
        assert_eq!(config.interval.get(), 10);
        let board = &config.boards[0];
        assert!(board.endpoint.websocket);
        assert!(!board.endpoint.insecure);
        assert_eq!(board.endpoint.timeout, 30);
        assert_eq!(board.report_interval.get(), 300);
        assert!(board.policy.allows("cpu.used_pct"));
        assert!(board.policy.allows("os.family"));
        assert!(!board.policy.allows("agent.interval_s"));
        assert!(!board.policy.allows("system.hostname"));
    }

    #[test]
    fn minimal_board_uses_secure_reporting_defaults() {
        check_defaults(&parse(TARGET).unwrap());
    }

    #[test]
    fn checks_transport_before_normalization() {
        let http = TARGET.replace("https:", "http:") + "\nuse_websocket=false";
        assert!(parse(&http).is_err());
        assert!(
            !parse_with_transport(&http, true).unwrap().boards[0]
                .endpoint
                .websocket
        );
        for path in ["", "a//b", "a/../b", "%2e", "a%2Fb", "a?b", "a#b"] {
            assert!(parent_url(&format!("https://example.invalid/{path}"), false).is_none());
        }
    }

    #[test]
    fn reads_local_interval_independently_of_boards() {
        assert_eq!(parse("config_version = 1").unwrap().interval.get(), 10);
        let source = &format!("sample_interval_secs = 1\n{TARGET}\nreport_interval_secs = 60");
        let config = parse(source).unwrap();
        assert_eq!(config.interval.get(), 1);
        assert_eq!(config.boards[0].report_interval.get(), 60);
        assert_eq!(parse(TARGET).unwrap().boards[0].report_interval.get(), 300);
    }

    #[test]
    fn rejects_invalid_permissions_and_report_periods() {
        for setting in [
            "use_websocket = 1",
            "ack_timeout_secs = 29",
            "permissions = 'ALL'",
            "report_interval_secs = 59",
            "report_interval_secs = 60.0",
            "whitelist = ['os.name', 'os.name']",
            "blacklist = ['os.*']",
            "whitelist = true",
        ] {
            assert!(parse(&format!("{TARGET}\n{setting}")).is_err());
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
        let error = parse("config_version = 1\n[[boards]]\npsk_base64 = 'redacted")
            .err()
            .unwrap();
        assert!(!error.contains("redacted"));
    }
}
