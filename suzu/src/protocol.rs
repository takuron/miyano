use crate::config::Endpoint;
use crate::data::Fields;
use base64::{Engine, engine::general_purpose::URL_SAFE_NO_PAD};
use ring::hmac;
use serde_json::Value;
use std::time::{SystemTime, UNIX_EPOCH};

/// Maximum complete v1 packet length in bytes.
// // v1 完整包最大字节数。
pub(crate) const LIMIT: usize = 65536;

/// Reads UTC Unix seconds, returning zero for an invalid clock.
// // 读取 UTC Unix 秒数，时钟异常时返回零。
pub(crate) fn now() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_secs()
}

/// Immutable payload shared by all attempts for one report.
// // 一份报告的所有发送尝试共用的不可变负载。
pub(crate) struct Report {
    /// Original reporting time in Unix seconds.
    // // 原始汇报时间，单位 Unix 秒。
    pub(crate) at: u64,
    json: String,
}

impl Report {
    /// Encodes authorized fields within the v1 packet size limit.
    // // 在 v1 包长限制内编码已授权字段。
    pub(crate) fn encode(at: u64, fields: &Fields) -> Option<Self> {
        let data: Vec<_> = fields
            .iter()
            .map(|(k, v)| serde_json::json!({"k":k,"v":v.as_ref()}))
            .collect();
        let json = format!(
            r#"{{"version":1,"status":8,"reported_at":{at},"data":{}}}"#,
            Value::Array(data)
        );
        (json.len() <= LIMIT - 58 && (1..=9_007_199_254_740_991).contains(&at))
            .then_some(Self { at, json })
    }

    /// Signs the original payload unless the wall clock has moved backwards.
    // // 为原始负载签名，时钟回拨时暂停发送。
    pub(crate) fn packet(&self, endpoint: &Endpoint, time: u64) -> Option<Vec<u8>> {
        if time < self.at {
            return None;
        }
        let mut bytes = Vec::with_capacity(self.json.len() + 58);
        bytes.extend([1, 1]);
        bytes.extend(endpoint.uuid.as_bytes());
        bytes.extend(time.to_be_bytes());
        bytes.extend(self.json.as_bytes());
        let tag = sign(endpoint, b"probe/v1/agent-report", &bytes);
        bytes.extend(tag.as_ref());
        Some(bytes)
    }
}

fn sign(endpoint: &Endpoint, context: &[u8], data: &[u8]) -> hmac::Tag {
    let key = hmac::Key::new(hmac::HMAC_SHA256, &endpoint.key);
    let mut mac = hmac::Context::with_key(&key);
    mac.update(context);
    mac.update(data);
    mac.sign()
}

/// Signs one WebSocket upgrade request.
// // 签发一次 WebSocket 升级请求。
pub(crate) fn upgrade(endpoint: &Endpoint, time: u64) -> String {
    let mut data = endpoint.uuid.as_bytes().to_vec();
    data.extend(time.to_be_bytes());
    URL_SAFE_NO_PAD.encode(sign(endpoint, b"probe/v1/ws-upgrade", &data))
}

// 比较字符串外的冒号数和解析后的成员总数，识别扩展对象内被覆盖的重复键。
fn members(value: &Value) -> usize {
    match value {
        Value::Object(map) => map.len() + map.values().map(members).sum::<usize>(),
        Value::Array(items) => items.iter().map(members).sum(),
        _ => 0,
    }
}

/// Authenticates an ACK and returns the echoed report time, if valid.
// // 验证 ACK，成功时返回回显的汇报时间。
pub(crate) fn ack(endpoint: &Endpoint, packet: &[u8], time: u64) -> Option<u64> {
    if !(60..=LIMIT).contains(&packet.len())
        || packet[..2] != [1, 0x81]
        || packet[2..18] != *endpoint.uuid.as_bytes()
    {
        return None;
    }
    let signed = u64::from_be_bytes(packet[18..26].try_into().ok()?);
    if !(time.saturating_sub(30)..=time.saturating_add(5)).contains(&signed) {
        return None;
    }
    let (body, tag) = packet.split_at(packet.len() - 32);
    let key = hmac::Key::new(hmac::HMAC_SHA256, &endpoint.key);
    hmac::verify(
        &key,
        &[b"probe/v1/board-ack".as_slice(), body].concat(),
        tag,
    )
    .ok()?;
    let json = &body[26..];
    let value: Value = serde_json::from_slice(json).ok()?;
    let (mut quoted, mut escaped, mut count) = (false, false, 0);
    for &b in json {
        if escaped {
            escaped = false;
            continue;
        }
        match b {
            b'\\' => escaped = true,
            b'"' => quoted = !quoted,
            b':' if !quoted => count += 1,
            _ => {}
        }
    }
    if count != members(&value) || !matches!(value["status"].as_str(), Some("stored" | "ignored")) {
        return None;
    }
    value["reported_at"]
        .as_u64()
        .filter(|v| (1..=9_007_199_254_740_991).contains(v))
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn limits_encoded_bytes_and_preserves_text() {
        let mut fields = Fields::new();
        fields.insert("message", "测试".into());
        let report = Report::encode(1, &fields).unwrap();
        let parsed: Value = serde_json::from_str(&report.json).unwrap();
        assert_eq!(parsed["data"][0]["v"], "测试");
        let room = LIMIT - 58 - report.json.len() + "测试".len();
        fields.insert("message", "x".repeat(room).into());
        assert_eq!(Report::encode(1, &fields).unwrap().json.len(), LIMIT - 58);
        fields.insert("message", "x".repeat(room + 1).into());
        assert!(Report::encode(1, &fields).is_none());
    }

    #[test]
    fn matches_transport_vectors() {
        let endpoint = Endpoint {
            base: String::new(),
            uuid: "00112233-4455-4677-8899-aabbccddeeff".parse().unwrap(),
            key: std::array::from_fn(|i| i as u8),
            websocket: true,
            insecure: false,
            timeout: 30,
        };
        let t = 1700000000;
        let report = Report::encode(t, &Fields::new()).unwrap();
        assert_eq!(
            upgrade(&endpoint, t),
            "yKKRlc_537eMWaY4lRuDFQdRo9C2ExciFsIe3Wz1WgA"
        );
        assert!(report.packet(&endpoint, t - 1).is_none());
        for (delay, status, report_tag, ack_tag) in [
            (
                0,
                "stored",
                "76a1f5e9b709ebc4254f6385db2d85bd087cee89650bb3b82e0c922453f2fab8",
                "4b4a6bc865dec27dcd1d781464adfcede1565c2a96bf5f5c2aa6bd2fd09785d6",
            ),
            (
                30,
                "ignored",
                "610b180e9d6a70d98afcb036dc734b3b93f3163530d991426ade116766e67fa3",
                "32457d01eca76fe8729a90848833da4d746fc2e9e26ba8fca08ab4045dd532ea",
            ),
        ] {
            let time = t + delay;
            let mut bytes = report.packet(&endpoint, time).unwrap();
            let hex = |data: &[u8]| data.iter().map(|b| format!("{b:02x}")).collect::<String>();
            assert_eq!(bytes.len(), 117);
            assert_eq!(hex(&bytes[85..]), report_tag);
            bytes.truncate(26);
            bytes[1] = 0x81;
            let payload = format!(r#"{{"reported_at":{t},"status":"{status}"}}"#);
            for extra in ["", r#","x":{"a":1,"\u0061":2}"#] {
                bytes.truncate(26);
                bytes.extend(&payload.as_bytes()[..payload.len() - 1]);
                bytes.extend(extra.as_bytes());
                bytes.push(b'}');
                let tag = sign(&endpoint, b"probe/v1/board-ack", &bytes);
                bytes.extend(tag.as_ref());
                if extra.is_empty() {
                    assert_eq!(hex(tag.as_ref()), ack_tag);
                    assert_eq!(ack(&endpoint, &bytes, time + 30), Some(t));
                    assert_eq!(ack(&endpoint, &bytes, time - 5), Some(t));
                } else {
                    assert_eq!(ack(&endpoint, &bytes, time), None);
                }
                assert_eq!(ack(&endpoint, &bytes, time + 31), None);
                bytes[26] ^= 1;
                assert_eq!(ack(&endpoint, &bytes, time), None);
            }
        }
    }
}
