use crate::data::{Status, valid_text};
use serde::de::{Error, IgnoredAny, MapAccess, Visitor};
use serde::{Deserialize, Deserializer};
use std::fs::File;
use std::io::{self, Read};
use std::path::Path;

const MAX_BYTES: u64 = 64 * 1024;

struct Version;

impl<'de> Visitor<'de> for Version {
    type Value = u64;

    fn expecting(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("a versioned status object")
    }

    fn visit_map<M: MapAccess<'de>>(self, mut map: M) -> Result<u64, M::Error> {
        // 只提取顶层版本。跳过其余值，不构造对象，也不假设键的顺序。
        let mut version = None;
        while let Some(key) = map.next_key::<String>()? {
            if key == "version" {
                if version.is_some() {
                    return Err(M::Error::duplicate_field("version"));
                }
                version = Some(map.next_value::<u64>()?);
            } else {
                map.next_value::<IgnoredAny>()?;
            }
        }
        version.ok_or_else(|| M::Error::missing_field("version"))
    }
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct StatusV1 {
    #[serde(rename = "version")]
    _version: u64,
    status: u8,
    #[serde(default, deserialize_with = "message")]
    message: Option<String>,
}

// 缺省允许，显式 null 和不合规的公告必须拒绝。
fn message<'de, D: Deserializer<'de>>(de: D) -> Result<Option<String>, D::Error> {
    let text = String::deserialize(de)?;
    if !valid_text(&text) {
        return Err(D::Error::custom("Invalid status message"));
    }
    Ok(Some(text))
}

fn parse(bytes: &[u8]) -> Option<(Status, Option<String>)> {
    let mut de = serde_json::Deserializer::from_slice(bytes);
    if de.deserialize_map(Version).ok()? != 1 {
        return None;
    }
    de.end().ok()?;

    // 版本确认后再按 v1 解析同一份字节，避免两次开文件期间被替换。
    let file: StatusV1 = serde_json::from_slice(bytes).ok()?;
    let status = match file.status {
        0 => Status::Offline,
        4 => Status::Degraded,
        8 => Status::Normal,
        _ => return None,
    };
    Some((status, file.message))
}

/// Reads a local declaration, returning None for invalid content.
///
/// # Errors
/// Returns an I/O error if the configured file cannot be read.
// // 读取本轮本地声明，内容非法时返回 None。
// //
// // # 错误
// // 无法读取已配置的文件时返回 I/O 错误。
pub(crate) fn read(path: &Path) -> io::Result<Option<(Status, Option<String>)>> {
    let mut options = File::options();
    // Unix 先以非阻塞方式打开，避免路径被替换为没有写端的管道时卡住采样。
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.custom_flags(nix::libc::O_NONBLOCK);
    }
    #[cfg(not(unix))]
    if !path.metadata()?.is_file() {
        return Err(io::Error::other("Expected a regular status file"));
    }
    let file = options.read(true).open(path)?;
    if !file.metadata()?.is_file() {
        return Err(io::Error::other("Expected a regular status file"));
    }
    let mut bytes = Vec::new();
    file.take(MAX_BYTES + 1).read_to_end(&mut bytes)?;
    if bytes.len() as u64 > MAX_BYTES {
        return Ok(None);
    }
    Ok(parse(&bytes))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[cfg(unix)]
    #[test]
    fn rejects_fifo_without_waiting_for_a_writer() {
        let path = std::env::temp_dir().join(format!("suzu-fifo-{}", rand::random::<u64>()));
        nix::unistd::mkfifo(&path, nix::sys::stat::Mode::S_IRUSR).unwrap();
        assert!(read(&path).is_err());
        std::fs::remove_file(path).unwrap();
    }

    #[test]
    fn version_is_top_level_unique_and_order_independent() {
        assert_eq!(
            parse(br#"{"status":0,"version":1}"#),
            Some((Status::Offline, None))
        );
        assert_eq!(
            parse(br#"{"message":"OK","vers\u0069on":1,"status":8}"#),
            Some((Status::Normal, Some("OK".into())))
        );
        assert_eq!(
            parse(include_bytes!("../../docs/assets/status.example.json")),
            Some((
                Status::Degraded,
                Some("正在维护，部分服务暂时不可用。".into())
            ))
        );
        for invalid in [
            r#"{"status":8}"#,
            r#"{"version":2,"status":8}"#,
            r#"{"version":1.0,"status":8}"#,
            r#"{"version":"1","status":8}"#,
            r#"{"nested":{"version":1},"status":8}"#,
            r#"{"version":1,"vers\u0069on":1,"status":8}"#,
            r#"{"version":1,"status":8,"st\u0061tus":4}"#,
            r#"{"version":1,"status":8,"message":"a","message":"b"}"#,
            r#"{"version":1,"status":8,"extra":0}"#,
            r#"{"version":1}"#,
            r#"{"version":1,"status":1}"#,
            r#"{"version":1,"status":8.0}"#,
            r#"{"version":1,"status":8}{}"#,
            r#"[1,8,"OK"]"#,
        ] {
            assert!(parse(invalid.as_bytes()).is_none(), "{invalid}");
        }
    }

    #[test]
    fn message_must_be_valid_plain_text_when_present() {
        for invalid in ["null", "0", r#""""#, r#""<tag>""#, r#""a\nb""#] {
            assert!(
                parse(format!(r#"{{"version":1,"status":4,"message":{invalid}}}"#).as_bytes())
                    .is_none()
            );
        }
        for len in [512, 513] {
            let text = "🦀".repeat(len);
            let bytes = format!(r#"{{"version":1,"status":4,"message":"{text}"}}"#);
            assert_eq!(parse(bytes.as_bytes()).is_some(), len == 512);
        }
    }
}
