use crate::{
    config::Endpoint,
    protocol::{self, LIMIT, now},
};
use futures_util::{SinkExt, StreamExt};
use reqwest::{Client, Response, Upgraded};
use std::time::Duration;
use tokio::io::{AsyncRead, AsyncWrite};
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
    /// Pause both channels without rejecting a pending report.
    // // 升级限流只暂停两条通道，保留待发报告。
    UpgradeCooldown(Duration),
    /// Suspend both channels for the specified duration.
    // // 在指定时长内暂停两个通道。
    Cooldown(Duration),
    /// Invalid or unauthenticated response.
    // // 响应无效或未通过验签。
    Invalid,
}

#[derive(Clone, Copy, PartialEq)]
enum Request {
    Upgrade,
    Post,
}

// 远端文本只能用于精确匹配，日志只输出本地固定提示。
fn limit_hint(reason: &str) -> &'static str {
    match reason {
        "interval" => "Reason: interval. Check report spacing and other agents using this UUID.",
        "rate" => "Reason: rate. Check request volume and concurrent reports.",
        _ => "Rate limited. Check report spacing and request volume.",
    }
}

fn close_failure(code: u16, reason: &str) -> (Failure, &'static str) {
    match code {
        1008 => (Failure::Stop, "Check credentials and clock."),
        1002 | 1003 | 1007 | 1009 => (Failure::Drop, "Check report format and size."),
        1013 if reason == "busy" => (
            Failure::Retry,
            "Reason: busy. Board temporarily unavailable.",
        ),
        1013 => (
            Failure::Cooldown(Duration::from_secs(60)),
            limit_hint(reason),
        ),
        _ => (Failure::Retry, ""),
    }
}

impl Request {
    fn classify(self, status: u16, retry_after: Option<u64>) -> Failure {
        // 401 和 403 都可能是临时拒绝。429 冷却覆盖两个通道。
        match status {
            429 => {
                // 超出一天的指示无效，仍须遵守两条通道共用的最低冷却。
                let seconds = retry_after.filter(|&s| s <= 86400).unwrap_or(60).max(60);
                let delay = Duration::from_secs(seconds);
                match self {
                    Self::Upgrade => Failure::UpgradeCooldown(delay),
                    Self::Post => Failure::Cooldown(delay),
                }
            }
            401 | 403 | 408 | 500..=599 => Failure::Retry,
            _ if self == Self::Upgrade => Failure::Retry,
            400 | 404 | 405 | 413 | 415 | 426 => Failure::Drop,
            _ => Failure::Stop,
        }
    }

    fn rejected(self, board: usize, response: &Response) -> Failure {
        let status = response.status().as_u16();
        let retry_after = response
            .headers()
            .get("retry-after")
            .and_then(|h| h.to_str().ok())
            .filter(|value| value.bytes().all(|b| b.is_ascii_digit()))
            .and_then(|value| value.parse().ok());
        let failure = self.classify(status, retry_after);
        let channel = match self {
            Self::Upgrade => "WebSocket upgrade",
            Self::Post => "POST",
        };
        let hint = match status {
            401 => "Check credentials and clock.",
            403 => "Check access rules and reverse proxy.",
            404 | 405 | 426 => "Check the endpoint and reverse proxy.",
            400 | 413 | 415 => "Check request format and size.",
            429 => limit_hint(
                response
                    .headers()
                    .get("x-probe-error")
                    .and_then(|value| value.to_str().ok())
                    .unwrap_or_default(),
            ),
            _ => "Check Board availability.",
        };
        // 每次拒绝均输出状态码，不输出 URL、响应正文或认证材料。
        let action = match failure {
            Failure::Retry if self == Self::Upgrade => {
                "Backing off WebSocket. POST remains available."
            }
            Failure::Retry => "Will retry if attempts remain.",
            Failure::UpgradeCooldown(_) | Failure::Cooldown(_) => "Pausing both channels.",
            Failure::Drop => "Skipping this report.",
            Failure::Stop => "Stopping this Board.",
            Failure::Invalid => "Invalid acknowledgement.",
        };
        eprintln!("Board {board}: {channel} rejected (HTTP {status}). {hint} {action}");
        failure
    }
}

/// Posts one binary packet and checks that its ACK echoes the report time.
// // 提交一个二进制包并核对 ACK 回显的汇报时间。
pub(crate) async fn post(
    board: usize,
    client: &Client,
    endpoint: &Endpoint,
    packet: Vec<u8>,
    reported_at: u64,
) -> Result<protocol::Ack, Failure> {
    let mut response = client
        .post(format!("{}report", endpoint.base))
        .header("content-type", "application/octet-stream")
        .body(packet)
        .send()
        .await
        .map_err(|_| Failure::Retry)?;
    if response.status() != 200 {
        return Err(Request::Post.rejected(board, &response));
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
    post_ack(endpoint, &bytes, now(), reported_at)
}

// POST 只有一个响应，错配的有效 ACK 也不能作为可重试的网络故障。
fn post_ack(
    endpoint: &Endpoint,
    bytes: &[u8],
    time: u64,
    reported_at: u64,
) -> Result<protocol::Ack, Failure> {
    protocol::ack(endpoint, bytes, time)
        .filter(|ack| ack.at == reported_at)
        .ok_or(Failure::Invalid)
}

/// A single upgraded HTTP/1.1 stream and its independent heartbeat clock.
// // 一条升级后的 HTTP/1.1 连接及其独立心跳时钟。
pub(crate) struct Socket<S = Upgraded> {
    board: usize,
    stream: WebSocketStream<S>,
    heartbeat: Interval,
    counter: u64,
    pong_due: Option<Instant>,
}

impl Socket {
    /// Authenticates the upgrade using the same TLS policy as POST.
    // // 使用与 POST 相同的 TLS 策略认证升级请求。
    pub(crate) async fn connect(
        board: usize,
        client: &Client,
        endpoint: &Endpoint,
    ) -> Result<Self, Failure> {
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
            return Err(Request::Upgrade.rejected(board, &response));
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
            board,
            stream,
            heartbeat: heartbeat_clock(),
            counter: 0,
            pong_due: None,
        })
    }

    /// Closes a diagnostic connection without a report.
    // // 正常关闭诊断连接，不发送报告。
    pub(crate) async fn close_test(mut self) {
        let _ = tokio::time::timeout(Duration::from_secs(1), self.stream.close(None)).await;
    }

    /// Attempts a protocol-error close before dropping an invalid connection.
    // // 丢弃异常连接前尝试发送协议错误关闭帧，避免无限等待。
    pub(crate) async fn close_invalid(mut self) {
        use tokio_tungstenite::tungstenite::protocol::{CloseFrame, frame::coding::CloseCode};
        let frame = CloseFrame {
            code: CloseCode::Protocol,
            reason: "Invalid acknowledgement".into(),
        };
        let _ = tokio::time::timeout(Duration::from_secs(1), self.stream.close(Some(frame))).await;
    }
}

/// A ready heartbeat or input frame, handled outside the cancellable wait.
// // 已到期的心跳或已收到的帧，在可取消的等待结束后处理。
pub(crate) enum Event {
    /// The next heartbeat is due.
    // // 心跳到期。
    Heartbeat,
    /// A complete incoming frame.
    // // 已收到完整的入站帧。
    Frame(Message),
}

impl<S: AsyncRead + AsyncWrite + Unpin> Socket<S> {
    /// Waits for a frame or heartbeat without starting a write.
    // // 等待帧或心跳，不在可取消的等待中开始写入。
    pub(crate) async fn next_event(&mut self) -> Result<Event, Failure> {
        tokio::select! {
            biased;
            _ = sleep_until(self.pong_due.unwrap_or_else(Instant::now)), if self.pong_due.is_some() => Err(Failure::Retry),
            _ = self.heartbeat.tick(), if self.pong_due.is_none() => Ok(Event::Heartbeat),
            frame = self.stream.next() => Ok(Event::Frame(frame.ok_or(Failure::Retry)?.map_err(|_| Failure::Retry)?)),
        }
    }

    /// Completes control writes or verifies a binary ACK before returning.
    // // 返回前完成控制帧写入或验证二进制 ACK。
    pub(crate) async fn handle(
        &mut self,
        event: Event,
        endpoint: &Endpoint,
        limit: Option<Instant>,
    ) -> Result<Option<protocol::Ack>, Failure> {
        let mut deadline = Instant::now() + Duration::from_secs(15);
        if let Some(end) = limit {
            deadline = deadline.min(end);
        }
        if let Some(end) = self.pong_due {
            deadline = deadline.min(end);
        }
        match event {
            Event::Heartbeat => {
                let next = self.counter.wrapping_add(1);
                let ping = Message::Ping(next.to_be_bytes().to_vec().into());
                timeout_at(deadline, self.stream.send(ping))
                    .await
                    .map_err(|_| Failure::Retry)?
                    .map_err(|_| Failure::Retry)?;
                self.counter = next;
                self.pong_due = Some(Instant::now() + Duration::from_secs(15));
            }
            Event::Frame(Message::Binary(data)) => {
                return protocol::ack(endpoint, &data, now())
                    .map(Some)
                    .ok_or(Failure::Invalid);
            }
            Event::Frame(Message::Ping(_)) => {
                // 底层已经排队自动 Pong，必须刷新后才允许开始下一次业务写入。
                timeout_at(deadline, self.stream.flush())
                    .await
                    .map_err(|_| Failure::Retry)?
                    .map_err(|_| Failure::Retry)?;
            }
            Event::Frame(Message::Pong(data)) => {
                if data[..] == self.counter.to_be_bytes() {
                    self.pong_due = None;
                }
            }
            Event::Frame(Message::Close(close)) => {
                let _ = timeout_at(deadline, self.stream.flush()).await;
                let Some(frame) = close else {
                    return Err(Failure::Retry);
                };
                let code = u16::from(frame.code);
                let (failure, hint) = close_failure(code, &frame.reason);
                if code != 1000 {
                    eprintln!("Board {}: WebSocket closed ({code}). {hint}", self.board);
                }
                return Err(failure);
            }
            _ => return Err(Failure::Invalid),
        }
        Ok(None)
    }

    /// Returns None only for an ACK timeout after a completed write.
    // // 仅在写入完成后等待 ACK 超时时返回 None。
    pub(crate) async fn deliver(
        &mut self,
        endpoint: &Endpoint,
        packet: Vec<u8>,
        at: u64,
        deadline: Instant,
    ) -> Result<Option<protocol::Ack>, Failure> {
        // 写入与确认共用业务截止时间。部分写入超时必须废弃连接。
        let end = self.pong_due.map_or(deadline, |due| due.min(deadline));
        timeout_at(end, self.stream.send(Message::Binary(packet.into())))
            .await
            .map_err(|_| Failure::Retry)?
            .map_err(|_| Failure::Retry)?;
        loop {
            let Ok(event) = timeout_at(deadline, self.next_event()).await else {
                return Ok(None);
            };
            if let Some(ack) = self.handle(event?, endpoint, Some(deadline)).await?
                && ack.at == at
            {
                return Ok(Some(ack));
            }
            // 即使错误回显或控制帧连续可读，也不能延长本轮确认期限。
            if Instant::now() >= deadline {
                return Ok(None);
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use ring::hmac;

    fn endpoint() -> Endpoint {
        Endpoint {
            base: String::new(),
            uuid: "00112233-4455-4677-8899-aabbccddeeff".parse().unwrap(),
            key: hmac::Key::new(
                hmac::HMAC_SHA256,
                &std::array::from_fn::<_, 32, _>(|i| i as u8),
            ),
            websocket: false,
            insecure: false,
            timeout: 30,
        }
    }

    #[test]
    fn signed_post_ack_must_match_the_request() {
        let endpoint = endpoint();
        // 第 9 节的 stored ACK，签名有效也不能确认另一份报告。
        let time = 1_700_000_000;
        let mut ack = vec![1, 0x81];
        ack.extend(endpoint.uuid.as_bytes());
        ack.extend(1_700_000_000u64.to_be_bytes());
        ack.extend(br#"{"reported_at":1700000000,"status":"stored"}"#);
        let tag = "4b4a6bc865dec27dcd1d781464adfcede1565c2a96bf5f5c2aa6bd2fd09785d6";
        ack.extend(
            (0..64)
                .step_by(2)
                .map(|i| u8::from_str_radix(&tag[i..i + 2], 16).unwrap()),
        );
        assert_eq!(
            post_ack(&endpoint, &ack, time, time),
            Ok(protocol::Ack {
                at: time,
                stored: true
            })
        );
        assert_eq!(
            post_ack(&endpoint, &ack, time, time + 60),
            Err(Failure::Invalid)
        );
    }

    #[test]
    fn close_diagnostics_only_use_known_reasons() {
        let cooldown = || Failure::Cooldown(Duration::from_secs(60));
        for reason in ["rate", "interval"] {
            let (failure, hint) = close_failure(1013, reason);
            assert_eq!(failure, cooldown());
            assert_eq!(hint, limit_hint(reason));
            assert!(hint.contains(reason));
        }
        let (failure, hint) = close_failure(1013, "busy");
        assert_eq!(failure, Failure::Retry);
        assert!(hint.contains("busy"));
        for reason in ["", "busy\x1b[2J", "interval\nsecret", "RATE"] {
            assert_eq!(limit_hint(reason), limit_hint(""));
            assert_eq!(close_failure(1013, reason), (cooldown(), limit_hint("")));
        }
        for code in [1002, 1003, 1007, 1009] {
            assert_eq!(close_failure(code, "rate").0, Failure::Drop);
        }
        assert_eq!(close_failure(1008, "busy").0, Failure::Stop);
        assert_eq!(close_failure(1000, "rate").0, Failure::Retry);
    }

    #[test]
    fn upgrade_and_post_have_distinct_rejection_policies() {
        for request in [Request::Upgrade, Request::Post] {
            for code in [401, 403, 408, 500, 503] {
                assert_eq!(request.classify(code, None), Failure::Retry);
            }
            for seconds in [10, 60, 105, 86400, 86401, u64::MAX] {
                let delay = Duration::from_secs(if seconds > 86400 { 60 } else { seconds.max(60) });
                assert_eq!(
                    request.classify(429, Some(seconds)),
                    if request == Request::Upgrade {
                        Failure::UpgradeCooldown(delay)
                    } else {
                        Failure::Cooldown(delay)
                    }
                );
            }
        }
        for code in [400, 404, 405, 413, 415, 426] {
            assert_eq!(Request::Upgrade.classify(code, None), Failure::Retry);
            assert_eq!(Request::Post.classify(code, None), Failure::Drop);
        }
    }

    #[tokio::test(start_paused = true)]
    async fn heartbeat_skips_missed_periods_without_drifting() {
        let start = Instant::now();
        let mut clock = heartbeat_clock();
        assert_eq!(clock.tick().await, start + Duration::from_secs(30));
        tokio::time::advance(Duration::from_secs(65)).await;
        clock.tick().await;
        assert_eq!(clock.tick().await, start + Duration::from_secs(120));
    }

    async fn pair(
        capacity: usize,
    ) -> (
        Socket<tokio::io::DuplexStream>,
        WebSocketStream<tokio::io::DuplexStream>,
    ) {
        let (client, server) = tokio::io::duplex(capacity);
        let socket = Socket {
            board: 1,
            stream: WebSocketStream::from_raw_socket(client, Role::Client, None).await,
            heartbeat: heartbeat_clock(),
            counter: 0,
            pong_due: None,
        };
        (
            socket,
            WebSocketStream::from_raw_socket(server, Role::Server, None).await,
        )
    }

    #[tokio::test(start_paused = true)]
    async fn blocked_writes_fail_but_ack_timeout_preserves_socket() {
        let (mut blocked, _peer) = pair(1).await;
        let limit = Duration::from_secs(5);
        let deadline = Instant::now() + limit;
        assert_eq!(
            blocked
                .deliver(&endpoint(), vec![1; 128], 100, deadline)
                .await,
            Err(Failure::Retry)
        );
        assert_eq!(Instant::now(), deadline);

        let (mut ws, mut peer) = pair(256).await;
        let deadline = Instant::now() + limit;
        assert_eq!(
            ws.deliver(&endpoint(), vec![1], 100, deadline).await,
            Ok(None)
        );
        assert_eq!(Instant::now(), deadline);
        assert!(matches!(peer.next().await, Some(Ok(Message::Binary(_)))));
        peer.send(Message::Ping(vec![7].into())).await.unwrap();
        let event = ws.next_event().await.unwrap();
        ws.handle(event, &endpoint(), None).await.unwrap();
        assert_eq!(
            peer.next().await.unwrap().unwrap(),
            Message::Pong(vec![7].into())
        );
    }

    #[tokio::test(start_paused = true)]
    async fn cancelled_wait_and_blocked_ping_do_not_arm_pong() {
        let (mut ws, _peer) = pair(1).await;
        let start = Instant::now();
        assert!(
            timeout_at(start + Duration::from_secs(29), ws.next_event())
                .await
                .is_err()
        );
        let event = ws.next_event().await.unwrap();
        assert_eq!(Instant::now() - start, Duration::from_secs(30));
        assert_eq!(
            ws.handle(event, &endpoint(), None).await,
            Err(Failure::Retry)
        );
        assert_eq!(ws.counter, 0);
        assert_eq!(ws.pong_due, None);
    }

    #[tokio::test(start_paused = true)]
    async fn heartbeat_starts_pong_timer_only_after_write() {
        let (mut ws, mut peer) = pair(256).await;
        let event = ws.next_event().await.unwrap();
        assert_eq!(ws.pong_due, None);
        ws.handle(event, &endpoint(), None).await.unwrap();
        assert_eq!(ws.pong_due, Some(Instant::now() + Duration::from_secs(15)));
        assert_eq!(
            peer.next().await.unwrap().unwrap(),
            Message::Ping(1u64.to_be_bytes().to_vec().into())
        );
        peer.flush().await.unwrap();
        let event = ws.next_event().await.unwrap();
        ws.handle(event, &endpoint(), None).await.unwrap();
        assert_eq!(ws.pong_due, None);
    }

    #[tokio::test(start_paused = true)]
    async fn ws_ignores_stale_ack_and_handles_ping_before_matching_ack() {
        let (mut ws, mut peer) = pair(1024).await;
        let endpoint = endpoint();
        let at = now();
        let send_ack = |echo: u64| {
            let mut bytes = vec![1, 0x81];
            bytes.extend(endpoint.uuid.as_bytes());
            bytes.extend(at.to_be_bytes());
            bytes.extend(format!(r#"{{"reported_at":{echo},"status":"ignored"}}"#).as_bytes());
            let tag = hmac::sign(
                &endpoint.key,
                &[b"probe/v1/board-ack".as_slice(), &bytes].concat(),
            );
            bytes.extend(tag.as_ref());
            Message::Binary(bytes.into())
        };
        let report =
            protocol::Report::encode(at, crate::data::Status::Normal, &Default::default()).unwrap();
        let packet = report.packet(&endpoint, at).unwrap();
        let deadline = Instant::now() + Duration::from_secs(30);
        let server = async {
            assert!(matches!(peer.next().await, Some(Ok(Message::Binary(_)))));
            peer.send(send_ack(at - 60)).await.unwrap();
            peer.send(Message::Ping(vec![8].into())).await.unwrap();
            assert_eq!(
                peer.next().await.unwrap().unwrap(),
                Message::Pong(vec![8].into())
            );
            peer.send(send_ack(at)).await.unwrap();
        };
        let (result, ()) = timeout_at(deadline, async {
            tokio::join!(ws.deliver(&endpoint, packet, at, deadline), server)
        })
        .await
        .unwrap();
        assert_eq!(result, Ok(Some(protocol::Ack { at, stored: false })));
    }
}
