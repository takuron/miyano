use crate::{
    config::Endpoint,
    protocol::{self, LIMIT, now},
};
use futures_util::{SinkExt, StreamExt};
use reqwest::{Client, Response, Upgraded};
use std::time::Duration;
use tokio::time::{Instant, Interval, MissedTickBehavior, interval_at, sleep_until, timeout_at};
use tokio_tungstenite::{
    WebSocketStream,
    tungstenite::{
        Message,
        handshake::{client::generate_key, derive_accept_key},
        protocol::{Role, WebSocketConfig},
    },
};

/// Starts a 30-second WebSocket clock without replaying missed heartbeats.
// // 启动 30 秒 WebSocket 时钟，跳过暂停期间错过的心跳。
fn heartbeat_clock() -> Interval {
    let period = Duration::from_secs(30);
    let mut clock = interval_at(Instant::now() + period, period);
    clock.set_missed_tick_behavior(MissedTickBehavior::Skip);
    clock
}

/// Classified failures shared by POST and WebSocket.
// // POST 和 WebSocket 共用的错误分类。
#[derive(Debug, PartialEq)]
pub(crate) enum Failure {
    /// Connection lost or service temporarily unavailable.
    // // 连接中断或服务暂不可用。
    Retry,
    /// Stop automatic attempts for configuration or authentication errors.
    // // 配置或认证错误，停止自动尝试。
    Stop,
    /// Discard the current report.
    // // 放弃当前报告。
    Drop,
    /// Suspend both channels for the specified duration.
    // // 在指定时长内暂停两个通道。
    Cooldown(Duration),
    /// Invalid or unauthenticated response.
    // // 响应无效或未通过验签。
    Invalid,
}

fn rejected(response: &Response) -> Failure {
    match response.status().as_u16() {
        429 => Failure::Cooldown(Duration::from_secs(
            response
                .headers()
                .get("retry-after")
                .and_then(|h| h.to_str().ok()?.parse().ok())
                .unwrap_or(60)
                .max(60),
        )),
        400 | 413 | 415 => Failure::Drop,
        408 | 500..=599 => Failure::Retry,
        _ => Failure::Stop,
    }
}

/// Posts one binary packet, limiting the response before authentication.
// // 提交一个二进制包，验签前限制响应体长度。
pub(crate) async fn post(
    client: &Client,
    endpoint: &Endpoint,
    packet: Vec<u8>,
) -> Result<u64, Failure> {
    let mut response = client
        .post(format!("{}report", endpoint.base))
        .header("content-type", "application/octet-stream")
        .body(packet)
        .send()
        .await
        .map_err(|_| Failure::Retry)?;
    if response.status() != 200 {
        return Err(rejected(&response));
    }
    if response.headers().get("content-type").is_none_or(|v| {
        !v.as_bytes()
            .eq_ignore_ascii_case(b"application/octet-stream")
    }) || response.content_length().is_some_and(|n| n > LIMIT as u64)
    {
        return Err(Failure::Invalid);
    }
    let mut bytes = Vec::new();
    while let Some(data) = response.chunk().await.map_err(|_| Failure::Retry)? {
        if bytes.len() + data.len() > LIMIT {
            return Err(Failure::Invalid);
        }
        bytes.extend(data);
    }
    protocol::ack(endpoint, &bytes, now()).ok_or(Failure::Invalid)
}

/// A single upgraded HTTP/1.1 stream and its independent heartbeat clock.
// // 一条升级后的 HTTP/1.1 连接及其独立心跳时钟。
pub(crate) struct Socket {
    stream: WebSocketStream<Upgraded>,
    heartbeat: Interval,
    counter: u64,
    pong_due: Option<Instant>,
}

impl Socket {
    /// Authenticates the upgrade using the same TLS policy as POST.
    // // 使用与 POST 相同的 TLS 策略认证升级请求。
    pub(crate) async fn connect(client: &Client, endpoint: &Endpoint) -> Result<Self, Failure> {
        let key = generate_key();
        let time = now();
        // 直接使用 HTTP 客户端升级，避免两条通道的证书和重定向策略分叉。
        let response = client
            .get(format!("{}ws", endpoint.base))
            .header("connection", "Upgrade")
            .header("upgrade", "websocket")
            .header("sec-websocket-key", &key)
            .header("sec-websocket-version", "13")
            .header("x-agent-uuid", endpoint.uuid.to_string())
            .header("x-timestamp", time)
            .header("x-signature", protocol::upgrade(endpoint, time))
            .send()
            .await
            .map_err(|_| Failure::Retry)?;
        if response.status() != 101 {
            return Err(match response.status().as_u16() {
                401 | 403 | 429 => rejected(&response),
                _ => Failure::Retry,
            });
        }
        let headers = response.headers();
        if headers
            .get("upgrade")
            .is_none_or(|v| !v.as_bytes().eq_ignore_ascii_case(b"websocket"))
            || !headers
                .get_all("connection")
                .iter()
                .filter_map(|v| v.to_str().ok())
                .flat_map(|v| v.split(','))
                .any(|v| v.trim().eq_ignore_ascii_case("upgrade"))
            || headers
                .get("sec-websocket-accept")
                .is_none_or(|v| v != derive_accept_key(key.as_bytes()).as_str())
            || headers.contains_key("sec-websocket-extensions")
            || headers.contains_key("sec-websocket-protocol")
        {
            return Err(Failure::Retry);
        }
        let io = response.upgrade().await.map_err(|_| Failure::Retry)?;
        let config = WebSocketConfig::default()
            .max_frame_size(Some(LIMIT))
            .max_message_size(Some(LIMIT))
            .read_buffer_size(8192)
            .write_buffer_size(8192);
        let stream = WebSocketStream::from_raw_socket(io, Role::Client, Some(config)).await;
        Ok(Self {
            stream,
            heartbeat: heartbeat_clock(),
            counter: 0,
            pong_due: None,
        })
    }

    /// Sends one report as a binary message.
    // // 以二进制消息发送单份报告。
    pub(crate) async fn send(&mut self, packet: Vec<u8>) -> Result<(), Failure> {
        self.stream
            .send(Message::Binary(packet.into()))
            .await
            .map_err(|_| Failure::Retry)
    }

    /// Processes control frames while waiting for an authenticated ACK.
    // // 等待有效 ACK 期间持续处理控制帧。
    pub(crate) async fn receive(&mut self, endpoint: &Endpoint) -> Result<u64, Failure> {
        loop {
            let frame = tokio::select! {
                biased;
                _ = sleep_until(self.pong_due.unwrap_or_else(Instant::now)), if self.pong_due.is_some() => {
                    return Err(Failure::Retry);
                }
                _ = self.heartbeat.tick() => {
                    self.counter += 1;
                    let deadline = Instant::now() + Duration::from_secs(15);
                    self.pong_due = Some(deadline);
                    let ping = Message::Ping(self.counter.to_be_bytes().to_vec().into());
                    timeout_at(deadline, self.stream.send(ping)).await
                        .map_err(|_| Failure::Retry)?.map_err(|_| Failure::Retry)?;
                    continue;
                }
                frame = self.stream.next() => frame.ok_or(Failure::Retry)?.map_err(|_| Failure::Retry)?,
            };
            match frame {
                Message::Binary(data) => {
                    return protocol::ack(endpoint, &data, now()).ok_or(Failure::Invalid);
                }
                Message::Ping(_) => self.stream.flush().await.map_err(|_| Failure::Retry)?,
                Message::Pong(data) => {
                    if data[..] == self.counter.to_be_bytes() {
                        self.pong_due = None;
                    }
                }
                Message::Close(close) => {
                    let _ = self.stream.flush().await;
                    return Err(match close {
                        Some(frame) => match u16::from(frame.code) {
                            1008 => Failure::Stop,
                            1002 | 1003 | 1007 | 1009 => Failure::Drop,
                            1013 if frame.reason != "busy" => {
                                Failure::Cooldown(Duration::from_secs(60))
                            }
                            _ => Failure::Retry,
                        },
                        None => Failure::Retry,
                    });
                }
                _ => return Err(Failure::Invalid),
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[tokio::test(start_paused = true)]
    async fn heartbeat_skips_missed_periods_without_drifting() {
        let start = Instant::now();
        let mut clock = heartbeat_clock();
        assert_eq!(clock.tick().await, start + Duration::from_secs(30));
        tokio::time::advance(Duration::from_secs(65)).await;
        clock.tick().await;
        assert_eq!(clock.tick().await, start + Duration::from_secs(120));
    }
}
