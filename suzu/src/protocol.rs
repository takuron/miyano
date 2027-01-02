use crate::config::Endpoint;
use crate::data::{Fields, Status};
use base64::{Engine, engine::general_purpose::URL_SAFE_NO_PAD};
use ring::hmac;
use serde::de::{Deserialize, Deserializer, Error, MapAccess, SeqAccess, Visitor};
use serde::{Serialize, Serializer};
use std::time::{SystemTime, UNIX_EPOCH};
use std::{collections::HashSet, fmt};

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

#[derive(Serialize)]
struct Payload<'a> {
    version: u8,
    status: u8,
    reported_at: u64,
    #[serde(serialize_with = "serialize_fields")]
    data: &'a Fields,
}

// 按字段表的稳定顺序直接写入数组，键值均借用原数据。
fn serialize_fields<S: Serializer>(fields: &Fields, serializer: S) -> Result<S::Ok, S::Error> {
    #[derive(Serialize)]
    struct Field<'a> {
        k: &'a str,
        v: &'a str,
    }
    serializer.collect_seq(fields.iter().map(|(k, v)| Field { k, v }))
}

impl Report {
    /// Encodes authorized fields within the v1 packet size limit.
    // // 在 v1 包长限制内编码已授权字段。
    pub(crate) fn encode(at: u64, status: Status, fields: &Fields) -> Option<Self> {
        if !(1..=9_007_199_254_740_991).contains(&at) {
            return None;
        }
        let json = serde_json::to_string(&Payload {
            version: 1,
            status: status as u8,
            reported_at: at,
            data: fields,
        })
        .ok()?;
        (json.len() <= LIMIT - 58).then_some(Self { at, json })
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
    let mut mac = hmac::Context::with_key(&endpoint.key);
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

// 仅顶层读取业务字段。扩展对象与数组仍须完整解析，不能直接跳过子树。
struct AckVisitor;

impl<'de> Visitor<'de> for AckVisitor {
    type Value = Ack;

    fn expecting(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("a v1 acknowledgement object")
    }

    fn visit_map<M: MapAccess<'de>>(self, mut map: M) -> Result<Ack, M::Error> {
        let mut at = None;
        let mut status = None;
        let mut extensions = HashSet::new();
        while let Some(key) = map.next_key::<String>()? {
            match key.as_str() {
                "reported_at" if at.is_none() => at = Some(map.next_value::<u64>()?),
                "status" if status.is_none() => status = Some(map.next_value::<String>()?),
                "reported_at" | "status" => return Err(M::Error::custom("Duplicate ACK field")),
                _ => read_extension(key, &mut extensions, &mut map)?,
            }
        }
        if !matches!(status.as_deref(), Some("stored" | "ignored")) {
            return Err(M::Error::custom("Invalid ACK status"));
        }
        at.filter(|v| (1..=9_007_199_254_740_991).contains(v))
            .map(|at| Ack {
                at,
                stored: status.as_deref() == Some("stored"),
            })
            .ok_or_else(|| M::Error::custom("Invalid ACK time"))
    }
}

// 按解码后的键名去重，每个对象单独维护集合，避免保留完整扩展值。
fn read_extension<'de, M: MapAccess<'de>>(
    key: String,
    keys: &mut HashSet<String>,
    map: &mut M,
) -> Result<(), M::Error> {
    if !keys.insert(key) {
        return Err(M::Error::custom("Duplicate extension field"));
    }
    map.next_value::<Extension>()?;
    Ok(())
}

struct Extension;

impl<'de> Deserialize<'de> for Extension {
    fn deserialize<D: Deserializer<'de>>(de: D) -> Result<Self, D::Error> {
        de.deserialize_any(Self)
    }
}

impl<'de> Visitor<'de> for Extension {
    type Value = Self;

    fn expecting(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("a JSON value with unique object members")
    }

    fn visit_map<M: MapAccess<'de>>(self, mut map: M) -> Result<Self, M::Error> {
        let mut keys = HashSet::new();
        while let Some(key) = map.next_key::<String>()? {
            read_extension(key, &mut keys, &mut map)?;
        }
        Ok(self)
    }

    fn visit_seq<S: SeqAccess<'de>>(self, mut seq: S) -> Result<Self, S::Error> {
        while seq.next_element::<Self>()?.is_some() {}
        Ok(self)
    }

    fn visit_unit<E>(self) -> Result<Self, E> {
        Ok(self)
    }
    fn visit_bool<E>(self, _: bool) -> Result<Self, E> {
        Ok(self)
    }
    fn visit_i64<E>(self, _: i64) -> Result<Self, E> {
        Ok(self)
    }
    fn visit_u64<E>(self, _: u64) -> Result<Self, E> {
        Ok(self)
    }
    fn visit_f64<E>(self, _: f64) -> Result<Self, E> {
        Ok(self)
    }
    fn visit_str<E>(self, _: &str) -> Result<Self, E> {
        Ok(self)
    }
}

/// Verified acknowledgement for one report.
// // 已验签的单份报告确认。
#[derive(Debug, PartialEq, Eq)]
pub(crate) struct Ack {
    /// Echoed Unix time in seconds.
    // // 回显的 Unix 秒。
    pub(crate) at: u64,
    /// Whether the Board stored this report.
    // // 面板是否实际保存了本报告。
    pub(crate) stored: bool,
}

/// Authenticates an ACK and returns the echoed report time, if valid.
// // 验证 ACK，成功时返回回显的汇报时间。
pub(crate) fn ack(endpoint: &Endpoint, packet: &[u8], time: u64) -> Option<Ack> {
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
    hmac::verify(
        &endpoint.key,
        &[b"probe/v1/board-ack".as_slice(), body].concat(),
        tag,
    )
    .ok()?;
    let mut parser = serde_json::Deserializer::from_slice(&body[26..]);
    let at = (&mut parser).deserialize_map(AckVisitor).ok()?;
    parser.end().ok()?;
    Some(at)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::Value;

    #[test]
    fn borrowed_fields_preserve_wire_bytes() {
        let fields = Fields::from([
            ("message", "维护\n\"x\"".into()),
            ("cpu.used_pct", "0".into()),
        ]);
        let report = Report::encode(123, Status::Normal, &fields).unwrap();
        drop(fields);
        assert_eq!(
            report.json,
            r#"{"version":1,"status":8,"reported_at":123,"data":[{"k":"cpu.used_pct","v":"0"},{"k":"message","v":"维护\n\"x\""}]}"#
        );
    }

    #[test]
    fn status_survives_filtering_and_retries_but_message_requires_authorization() {
        use crate::data::Snapshot;
        use crate::report::{Policy, Template, report_fields};
        use std::num::NonZeroU64;

        let endpoint = test_endpoint();
        for status in [Status::Offline, Status::Degraded, Status::Normal] {
            let mut snapshot = Snapshot::default();
            snapshot.status = status;
            snapshot.field("message", Some("维护".into()));
            for (template, allowed) in [
                (Template::None, false),
                (Template::Default, false),
                (Template::All, true),
            ] {
                let policy = Policy::new(template, Default::default(), Default::default());
                let fields = report_fields(&policy, NonZeroU64::MIN, &snapshot);
                let report = Report::encode(100, snapshot.status, &fields).unwrap();
                let parsed: Value = serde_json::from_str(&report.json).unwrap();
                assert_eq!(parsed["status"], status as u8);
                assert_eq!(parsed["version"], 1);
                if allowed {
                    assert!(
                        parsed["data"]
                            .as_array()
                            .unwrap()
                            .contains(&serde_json::json!({"k":"message","v":"维护"}))
                    );
                } else {
                    assert_eq!(parsed["data"], serde_json::json!([]));
                }
                let original = report.packet(&endpoint, 100).unwrap();
                let retry = report.packet(&endpoint, 101).unwrap();
                assert_eq!(
                    &original[26..original.len() - 32],
                    &retry[26..retry.len() - 32]
                );
            }
        }
    }

    #[test]
    fn limits_encoded_bytes_and_preserves_text() {
        let mut fields = Fields::new();
        fields.insert("message", "测试".into());
        let report = Report::encode(1, Status::Normal, &fields).unwrap();
        let parsed: Value = serde_json::from_str(&report.json).unwrap();
        assert_eq!(parsed["data"][0]["v"], "测试");
        let room = LIMIT - 58 - report.json.len() + "测试".len();
        fields.insert("message", "x".repeat(room).into());
        assert_eq!(
            Report::encode(1, Status::Normal, &fields)
                .unwrap()
                .json
                .len(),
            LIMIT - 58
        );
        fields.insert("message", "x".repeat(room + 1).into());
        assert!(Report::encode(1, Status::Normal, &fields).is_none());
    }

    fn test_endpoint() -> Endpoint {
        Endpoint {
            base: String::new(),
            uuid: "00112233-4455-4677-8899-aabbccddeeff".parse().unwrap(),
            key: hmac::Key::new(
                hmac::HMAC_SHA256,
                &std::array::from_fn::<_, 32, _>(|i| i as u8),
            ),
            websocket: true,
            insecure: false,
            timeout: 30,
        }
    }

    #[test]
    fn matches_transport_vectors() {
        let endpoint = test_endpoint();
        let t = 1700000000;
        let report = Report::encode(t, Status::Normal, &Fields::new()).unwrap();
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
                    assert_eq!(
                        ack(&endpoint, &bytes, time + 30),
                        Some(Ack {
                            at: t,
                            stored: status == "stored"
                        })
                    );
                    assert_eq!(
                        ack(&endpoint, &bytes, time - 5),
                        Some(Ack {
                            at: t,
                            stored: status == "stored"
                        })
                    );
                } else {
                    assert_eq!(ack(&endpoint, &bytes, time), None);
                }
                assert_eq!(ack(&endpoint, &bytes, time + 31), None);
                bytes[26] ^= 1;
                assert_eq!(ack(&endpoint, &bytes, time), None);
            }
        }
    }
    #[test]
    fn signed_ack_validates_all_extension_members_and_trailing_input() {
        let endpoint = test_endpoint();
        let check = |json: &str| {
            let mut packet = vec![1, 0x81];
            packet.extend(endpoint.uuid.as_bytes());
            packet.extend(100u64.to_be_bytes());
            packet.extend(json.as_bytes());
            let tag = sign(&endpoint, b"probe/v1/board-ack", &packet);
            packet.extend(tag.as_ref());
            ack(&endpoint, &packet, 100)
        };
        assert_eq!(
            check(
                r#"{"extra":[{"a":"x:\"y\\"},{"a":[null,true,-1,2,3.2,{"status":false}]}],"status":"stored","reported_at":100}"#
            ),
            Some(Ack {
                at: 100,
                stored: true
            })
        );
        assert_eq!(
            check(r#"{"reported_at":100,"st\u0061tus":"ignored","x":{"a":1},"y":{"a":2}}"#),
            Some(Ack {
                at: 100,
                stored: false
            })
        );
        for json in [
            r#"{"status":"stored","reported_at":100,"st\u0061tus":"ignored"}"#,
            r#"{"status":"stored","reported_at":100,"reported_at":100}"#,
            r#"{"status":"stored","reported_at":100,"x":[],"\u0078":{}}"#,
            r#"{"status":"stored","reported_at":100,"x":[[{"y":{"z":1,"\u007a":2}}]]}"#,
            r#"{"status":"stored","reported_at":100,"x":{"a":1,"a":null}}"#,
            r#"{"status":"stored","reported_at":100,"x":1e999}"#,
            r#"{"status":"stored","reported_at":100}{}"#,
            r#"{"status":"stored","reported_at":100.0}"#,
            r#"{"status":"stored","reported_at":0}"#,
            r#"{"status":"stored","reported_at":9007199254740992}"#,
            r#"{"status":"stored"}"#,
            r#"{"reported_at":100}"#,
            r#"{"status":"pending","reported_at":100}"#,
            r#"[{"status":"stored","reported_at":100}]"#,
        ] {
            assert_eq!(check(json), None, "{json}");
        }
    }
}
