use crate::{
    config::Endpoint,
    data::{Fields, Status},
    protocol::{Report, now},
    transport::{self, Failure, Socket},
};
use std::{future::pending, time::Duration};
use tokio::{
    sync::watch,
    time::{Instant, sleep_until, timeout},
};

/// Authorized snapshot and counter inputs frozen at report time.
// // 汇报到期时选定的已授权快照和计数。
pub(super) type Prepared = (u64, Status, Fields, Option<crate::report::Reading>);
type Input = watch::Receiver<Option<Prepared>>;

#[derive(Default)]
struct Backoff {
    level: u8,
    deadline: Option<Instant>,
}

impl Backoff {
    fn schedule(&mut self) {
        self.level = (self.level + 1).min(16);
        self.deadline = Some(self.next_deadline());
    }

    fn next_deadline(&self) -> Instant {
        // 级别从 1 开始。恢复后若减至 0，立即允许重连。
        let ceiling = match self.level {
            0 => 0,
            level => 5_000u64 << (level - 1),
        };
        let millis = rand::random_range(ceiling * 4 / 5..=ceiling);
        Instant::now() + Duration::from_millis(millis)
    }

    fn ease(&mut self) {
        // 原定拨号可能更早，减轻惩罚不能推迟它，也不能为仅 POST 模式创建拨号任务。
        self.level /= 2;
        self.deadline = self.deadline.map(|old| old.min(self.next_deadline()));
    }

    async fn wait(&self, cooldown: Instant) {
        match self.deadline {
            Some(at) => sleep_until(at.max(cooldown)).await,
            None => pending().await,
        }
    }
}

struct Attempt {
    report: Report,
    sent: u32,
    clock_wait: bool,
    due: Instant,
}

impl Attempt {
    fn new(report: Report) -> Self {
        Self {
            report,
            sent: 0,
            clock_wait: false,
            due: Instant::now(),
        }
    }

    fn defer_clock(&mut self, time: u64) -> bool {
        let wait = self.report.at.saturating_sub(time).clamp(1, 60);
        self.due = Instant::now() + Duration::from_secs(wait);
        !std::mem::replace(&mut self.clock_wait, true)
    }

    fn begin(&mut self, limit: Duration) {
        self.clock_wait = false;
        self.sent += 1;
        // 从实际发送时刻计算，第二、三次分别等待 A、2A。
        self.due = Instant::now() + limit * self.sent.min(2);
    }
}

struct Delivery {
    active: Option<Attempt>,
    cooldown: Instant,
    missed_reports: u8,
}

impl Delivery {
    const OFFLINE_THRESHOLD: u8 = 3;

    fn new() -> Self {
        Self {
            active: None,
            cooldown: Instant::now(),
            missed_reports: 0,
        }
    }

    fn cool_down(&mut self, delay: Duration, rejected: bool) {
        self.cooldown = self.cooldown.max(Instant::now() + delay);
        // 升级拒绝与业务报告无关。空闲连接的关闭也不能丢弃新报告。
        if rejected && self.active.as_ref().is_some_and(|a| a.sent > 0) {
            self.active = None;
        }
    }

    fn finish_unconfirmed(&mut self) {
        // 一份报告不论重传几次只结算一次。未开始投递的报告不计入通信故障。
        if self.active.take().is_some_and(|a| a.sent > 0) {
            self.missed_reports = (self.missed_reports + 1).min(Self::OFFLINE_THRESHOLD);
        }
    }

    fn replace(&mut self, report: Report) {
        self.finish_unconfirmed();
        self.active = Some(Attempt::new(report));
    }

    fn invalid_ack(&mut self) {
        // 空闲连接上的异常消息不能丢弃尚未投递的新报告。
        if self.active.as_ref().is_some_and(|a| a.sent > 0) {
            self.finish_unconfirmed();
        }
    }

    fn confirm(&mut self, at: u64, via_ws: bool, reconnect: &mut Backoff) -> bool {
        // 仅接受已实际发送且仍在等待确认的报告，迟到的旧 ACK 不改变当前状态。
        if !self
            .active
            .as_ref()
            .is_some_and(|a| a.sent > 0 && a.report.at == at)
        {
            return false;
        }
        if via_ws {
            *reconnect = Backoff::default();
        } else if self.missed_reports >= Self::OFFLINE_THRESHOLD {
            reconnect.ease();
        }
        self.missed_reports = 0;
        self.active = None;
        true
    }

    fn retry(&mut self, board: usize) {
        if self.active.as_ref().is_some_and(|a| a.sent >= 3) {
            eprintln!(
                "Board {board}: Report failed after three attempts. Waiting for the next report."
            );
            self.finish_unconfirmed();
        }
    }

    async fn wait(&self) {
        match &self.active {
            Some(a) => sleep_until(a.due.max(self.cooldown)).await,
            None => pending().await,
        }
    }
}

async fn receive(socket: &mut Option<Socket>) -> Result<(&mut Socket, transport::Event), Failure> {
    match socket {
        Some(ws) => {
            let event = ws.next_event().await?;
            Ok((ws, event))
        }
        None => pending().await,
    }
}

struct Channel {
    board: usize,
    ws_ack_timeouts: u8,
    client: reqwest::Client,
    socket: Option<Socket>,
    endpoint: Endpoint,
    limit: Duration,
    reconnect: Backoff,
}

impl Channel {
    fn backoff(&mut self) {
        self.reconnect.schedule();
        if let Some(deadline) = self.reconnect.deadline {
            let seconds = deadline
                .saturating_duration_since(Instant::now())
                .as_secs_f64();
            eprintln!(
                "Board {}: Next WebSocket attempt in {seconds:.1}s.",
                self.board
            );
        }
    }

    async fn connect(&mut self) -> Result<(), Failure> {
        let result = timeout(
            Duration::from_secs(15),
            Socket::connect(self.board, &self.client, &self.endpoint),
        )
        .await
        .unwrap_or(Err(Failure::Retry));
        match result {
            Ok(socket) => {
                self.socket = Some(socket);
                self.ws_ack_timeouts = 0;
                self.reconnect.deadline = None;
                Ok(())
            }
            Err(err) => {
                if err == Failure::Retry {
                    self.backoff();
                }
                Err(err)
            }
        }
    }

    // 只有 WebSocket 自身的读写错误或对端关闭才能在这里移除连接。
    async fn ws_failed(&mut self, failure: &Failure) {
        let Some(socket) = self.socket.take() else {
            return;
        };
        if matches!(failure, Failure::Retry | Failure::Invalid) {
            self.backoff();
        }
        if *failure == Failure::Invalid {
            eprintln!(
                "Board {}: Invalid WebSocket acknowledgement. Closing connection. Check protocol and key.",
                self.board
            );
            socket.close_invalid().await;
        }
    }

    async fn deliver(
        &mut self,
        state: &mut Delivery,
        rx: &Input,
    ) -> Result<Option<crate::protocol::Ack>, Failure> {
        // 新报告只替换业务负载，通道选择取决于配置、实际连接和重连期限。
        if self.endpoint.websocket && self.socket.is_none() && self.reconnect.deadline.is_none() {
            match self.connect().await {
                Ok(()) => {}
                Err(Failure::Retry) => {
                    eprintln!("Board {}: WebSocket unavailable. Trying POST.", self.board)
                }
                Err(err) => return Err(err),
            }
        }
        // 拨号期间可能已有更新的快照，尚未开始的投递可以被替换。
        if rx.has_changed().unwrap_or(true) {
            return Ok(None);
        }
        let Some(attempt) = state.active.as_mut() else {
            return Ok(None);
        };
        let time = now();
        let Some(packet) = attempt.report.packet(&self.endpoint, time) else {
            if attempt.defer_clock(time) {
                eprintln!(
                    "Board {}: Clock moved backwards. Pausing report until time recovers.",
                    self.board
                );
            }
            return Ok(None);
        };
        let deadline = Instant::now() + self.limit;
        attempt.begin(self.limit);
        let via_ws = self.socket.is_some();
        let at = attempt.report.at;
        let result = if let Some(ws) = self.socket.as_mut() {
            ws.deliver(&self.endpoint, packet, at, deadline).await
        } else {
            tokio::time::timeout_at(
                deadline,
                transport::post(self.board, &self.client, &self.endpoint, packet, at),
            )
            .await
            .ok()
            .transpose()
        };
        match result {
            Ok(Some(at)) => Ok(Some(at)),
            Err(err) => {
                if via_ws {
                    self.ws_failed(&err).await;
                } else if err == Failure::Invalid {
                    eprintln!(
                        "Board {}: Invalid or mismatched POST acknowledgement. Check protocol and key.",
                        self.board
                    );
                }
                Err(err)
            }
            Ok(None) => {
                if via_ws {
                    self.ws_ack_timeouts += 1;
                    if self.ws_ack_timeouts >= 2 {
                        self.socket = None;
                        self.backoff();
                    }
                }
                let channel = if via_ws { "WebSocket" } else { "POST" };
                eprintln!("Board {}: {channel} acknowledgement timed out.", self.board);
                state.retry(self.board);
                Ok(None)
            }
        }
    }
}

fn client(endpoint: &Endpoint) -> Result<reqwest::Client, ()> {
    reqwest::Client::builder()
        .redirect(reqwest::redirect::Policy::none())
        .retry(reqwest::retry::never())
        .http1_only()
        .pool_max_idle_per_host(0)
        .https_only(!endpoint.insecure)
        .danger_accept_invalid_certs(endpoint.insecure)
        .build()
        .map_err(|_| ())
}

/// Checks each configured endpoint without submitting a Report.
// // 逐个检查配置的入口，不提交报告。
pub(crate) async fn test_boards(boards: &[crate::config::BoardSettings]) -> bool {
    let mut success = !boards.is_empty();
    for (i, settings) in boards.iter().enumerate() {
        let endpoint = &settings.endpoint;
        let board = i + 1;
        let check = async {
            let client = client(endpoint)?;
            if endpoint.websocket {
                Socket::connect(board, &client, endpoint)
                    .await
                    .map_err(|_| ())?
                    .close_test()
                    .await;
            } else {
                // 不写入真实报告。405 只能确认路径和方法，不能验证 POST 凭证。
                let response = client
                    .head(format!("{}report", endpoint.base))
                    .send()
                    .await
                    .map_err(|_| ())?;
                if response.status() != 405
                    || !response.headers().get("allow").is_some_and(|v| v == "POST")
                {
                    return Err(());
                }
            }
            Ok(())
        };
        let ok = matches!(timeout(Duration::from_secs(15), check).await, Ok(Ok(())));
        let mode = if endpoint.websocket {
            "WebSocket handshake"
        } else {
            "POST route (credentials not tested)"
        };
        println!(
            "Board {board}: {mode}: {}",
            if ok { "OK" } else { "failed" }
        );
        success &= ok;
    }
    success
}

/// Drives one Board until shutdown or an unrecoverable configuration error.
// // 驱动单个目标，直到关闭或遇到不可恢复的配置错误。
pub(super) async fn run(board: usize, endpoint: Endpoint, mut rx: Input) -> Result<(), ()> {
    // 升级失败的连接可能正在关闭，POST 必须新建连接。
    let client = client(&endpoint)?;
    let limit = Duration::from_secs(endpoint.timeout);
    let mut channel = Channel {
        board,
        ws_ack_timeouts: 0,
        client,
        endpoint,
        limit,
        socket: None,
        reconnect: Backoff::default(),
    };
    let mut traffic = crate::report::Window::default();
    let mut state = Delivery::new();
    loop {
        // 空闲或等待重试期间继续保活，迟到的有效确认可以取消重发。
        let result = tokio::select! {
            biased;
            changed = rx.changed() => {
                if changed.is_err() { return Ok(()); }
                let latest = rx.borrow_and_update().clone();
                if let Some((at, status, mut fields, reading)) = latest {
                    traffic.prepare(at,reading,&mut fields);
                    let Some(report) = Report::encode(at, status, &fields) else {
                        state.finish_unconfirmed();
                        eprintln!("Board {board}: Report too large or invalid.");
                        continue;
                    };
                    state.replace(report);
                }
                continue;
            }
            event = receive(&mut channel.socket) => {
                // select 只取消等待。已选中的控制帧在有界写入完成前不交还连接。
                let response = match event {
                    Ok((ws, event)) => ws.handle(event, &channel.endpoint, None).await,
                    Err(err) => Err(err),
                };
                if let Err(err) = &response {
                    channel.ws_failed(err).await;
                }
                response
            }
            _ = state.wait() => channel.deliver(&mut state, &rx).await,
            _ = channel.reconnect.wait(state.cooldown) => {
                // 后台重连不重新提交已确认的报告，新报告到达时优先处理。
                tokio::select! {
                    changed = rx.changed() => {
                        if changed.is_err() { return Ok(()); }
                        rx.mark_changed();
                        continue;
                    }
                    _ = state.wait() => continue,
                    result = channel.connect() => match result {
                        Ok(()) | Err(Failure::Retry) => continue,
                        Err(err) => Err(err),
                    }
                }
            }
        };
        let failure = match result {
            Ok(Some(ack)) => {
                if state.confirm(ack.at, channel.socket.is_some(), &mut channel.reconnect) {
                    traffic.confirm(ack.at, ack.stored);
                    channel.ws_ack_timeouts = 0;
                }
                continue;
            }
            Ok(None) => continue,
            Err(failure) => failure,
        };
        match failure {
            Failure::Stop => {
                return Err(());
            }
            Failure::UpgradeCooldown(delay) | Failure::Cooldown(delay) => {
                state.cool_down(delay, matches!(failure, Failure::Cooldown(_)));
                eprintln!(
                    "Board {board}: Cooling down both channels for {}s.",
                    delay.as_secs()
                );
            }
            Failure::Retry => state.retry(board),
            Failure::Invalid => state.invalid_ack(),
            Failure::Drop => {
                eprintln!("Board {board}: Report dropped.");
                state.active = None;
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    fn sample(at: u64) -> Report {
        Report::encode(at, Status::Normal, &Default::default()).unwrap()
    }

    #[tokio::test(start_paused = true)]
    async fn reconnect_caps_at_level_sixteen_without_delaying_post() {
        let mut backoff = Backoff::default();
        let start = Instant::now();
        for failure in 1..=20 {
            backoff.schedule();
            let ceiling = Duration::from_secs(5u64 << (failure.min(16) - 1));
            let delay = backoff.deadline.unwrap() - start;
            assert!((ceiling * 4 / 5..=ceiling).contains(&delay));
        }
        let deadline = backoff.deadline.unwrap();
        let mut state = Delivery::new();
        // WSS 等待恢复期间，新的报告仍能按原周期投递并确认。
        for at in [300, 600] {
            sleep_until(start + Duration::from_secs(at)).await;
            state.replace(sample(at));
            tokio::select! {
                _ = backoff.wait(start) => panic!("Unexpected early reconnect"),
                _ = state.wait() => {}
            }
            begin(&mut state);
            state.confirm(at, false, &mut backoff);
            assert_eq!(backoff.deadline, Some(deadline));
            assert_eq!(Instant::now(), start + Duration::from_secs(at));
            assert!(state.active.is_none());
        }
        backoff.wait(start).await;
        assert_eq!(Instant::now(), deadline);
    }

    fn begin(state: &mut Delivery) {
        state
            .active
            .as_mut()
            .unwrap()
            .begin(Duration::from_secs(30));
    }

    #[test]
    fn invalid_ack_ends_only_a_sent_report_and_counts_it_once() {
        let mut state = Delivery::new();
        state.replace(sample(60));
        state.invalid_ack();
        assert_eq!(state.active.as_ref().unwrap().sent, 0);
        assert_eq!(state.missed_reports, 0);
        begin(&mut state);
        state.invalid_ack();
        assert!(state.active.is_none());
        state.invalid_ack();
        assert_eq!(state.missed_reports, 1);
        state.replace(sample(120));
        begin(&mut state);
        let mut backoff = Backoff::default();
        backoff.schedule();
        assert!(!state.confirm(60, true, &mut backoff));
        assert_eq!(backoff.level, 1);
        assert_eq!(state.missed_reports, 1);
        assert!(state.confirm(120, true, &mut backoff));
        assert_eq!(backoff.level, 0);
        assert_eq!(state.missed_reports, 0);
    }

    #[tokio::test(start_paused = true)]
    async fn three_reports_not_three_attempts_trigger_post_recovery() {
        let mut backoff = Backoff::default();
        for _ in 0..16 {
            backoff.schedule();
        }
        let mut state = Delivery::new();
        for round in 1..=3 {
            state.replace(sample(round * 300));
            for attempt in 1..=3 {
                state.wait().await;
                begin(&mut state);
                state.retry(1);
                let expected = if attempt == 3 { round } else { round - 1 };
                assert_eq!(state.missed_reports, u8::try_from(expected).unwrap());
            }
            state.retry(1);
            assert_eq!(state.missed_reports as u64, round);
            tokio::time::advance(Duration::from_secs(210)).await;
        }
        assert_eq!(backoff.level, 16);
        state.replace(sample(1200));
        begin(&mut state);
        state.confirm(900, false, &mut backoff);
        assert_eq!(state.missed_reports, 3);
        assert_eq!(backoff.level, 16);
        state.confirm(1200, false, &mut backoff);
        assert_eq!(state.missed_reports, 0);
        assert_eq!(backoff.level, 8);
        let deadline = backoff.deadline.unwrap();
        assert!(
            (Duration::from_secs(512)..=Duration::from_secs(640))
                .contains(&(deadline - Instant::now()))
        );
        state.replace(sample(1500));
        begin(&mut state);
        state.confirm(1500, false, &mut backoff);
        assert_eq!(backoff.deadline, Some(deadline));
        assert_eq!(backoff.level, 8);
    }

    #[test]
    fn confirmation_on_third_attempt_does_not_turn_two_misses_into_three() {
        let mut state = Delivery::new();
        let mut backoff = Backoff::default();
        backoff.schedule();
        let deadline = backoff.deadline;
        for at in [60, 120] {
            state.replace(sample(at));
            begin(&mut state);
        }
        state.replace(sample(180));
        assert_eq!(state.missed_reports, 2);
        for _ in 0..2 {
            begin(&mut state);
            state.retry(1);
        }
        begin(&mut state);
        state.confirm(180, false, &mut backoff);
        assert_eq!(state.missed_reports, 0);
        assert_eq!(backoff.level, 1);
        assert_eq!(backoff.deadline, deadline);
    }

    #[tokio::test(start_paused = true)]
    async fn replaced_reports_count_once_and_ws_can_recover_first() {
        let mut backoff = Backoff::default();
        backoff.schedule();
        let mut state = Delivery::new();
        state.replace(sample(60));
        state.replace(sample(120));
        assert_eq!(state.missed_reports, 0);
        for at in [180, 240, 300, 360] {
            begin(&mut state);
            state.retry(1);
            begin(&mut state);
            state.retry(1);
            state.replace(sample(at));
        }
        assert_eq!(state.missed_reports, 3);
        let start = Instant::now();
        backoff.wait(start).await;
        assert!(Instant::now() - start <= Duration::from_secs(5));
        backoff.deadline = None;
        state.confirm(360, true, &mut backoff);
        assert_eq!(state.missed_reports, 3);
        begin(&mut state);
        state.confirm(360, true, &mut backoff);
        assert_eq!(state.missed_reports, 0);
        assert_eq!(backoff.level, 0);
    }

    #[tokio::test(start_paused = true)]
    async fn easing_never_delays_or_creates_a_reconnect() {
        let mut backoff = Backoff::default();
        let mut state = Delivery::new();
        state.missed_reports = 3;
        state.replace(sample(300));
        begin(&mut state);
        state.confirm(300, false, &mut backoff);
        assert!(backoff.deadline.is_none());
        for _ in 0..15 {
            backoff.schedule();
        }
        let early = Instant::now() + Duration::from_secs(10);
        backoff.deadline = Some(early);
        backoff.ease();
        assert_eq!(backoff.level, 7);
        assert_eq!(backoff.deadline, Some(early));
        backoff.ease();
        backoff.ease();
        backoff.ease();
        assert_eq!(backoff.level, 0);
        assert_eq!(backoff.deadline, Some(Instant::now()));
    }

    #[tokio::test(start_paused = true)]
    async fn retry_wakes_at_deadline_or_later_cooldown() {
        let start = Instant::now();
        let mut state = Delivery {
            active: Some(Attempt::new(sample(100))),
            cooldown: start,
            ..Delivery::new()
        };
        state
            .active
            .as_mut()
            .unwrap()
            .begin(Duration::from_secs(37));
        state.wait().await;
        assert_eq!(Instant::now() - start, Duration::from_secs(37));
        state
            .active
            .as_mut()
            .unwrap()
            .begin(Duration::from_secs(37));
        state.cooldown = start + Duration::from_secs(120);
        state.wait().await;
        assert_eq!(Instant::now() - start, Duration::from_secs(120));
        state.confirm(100, false, &mut Backoff::default());
        assert!(
            timeout(Duration::from_secs(300), state.wait())
                .await
                .is_err()
        );
    }

    #[test]
    fn only_matching_ack_cancels_retry_and_next_period_resets_budget() {
        let mut state = Delivery {
            active: None,
            cooldown: Instant::now(),
            ..Delivery::new()
        };
        state.replace(sample(100));
        state
            .active
            .as_mut()
            .unwrap()
            .begin(Duration::from_secs(30));
        state.confirm(40, false, &mut Backoff::default());
        assert!(state.active.is_some());
        state.confirm(100, false, &mut Backoff::default());
        assert!(state.active.is_none());
        state.replace(sample(160));
        assert_eq!(state.active.as_ref().unwrap().sent, 0);
        for n in 1..=3 {
            let attempt = state.active.as_mut().unwrap();
            let start = Instant::now();
            attempt.begin(Duration::from_secs(30));
            assert!(attempt.due >= start + Duration::from_secs(30 * n.min(2)));
            state.retry(1);
        }
        assert!(state.active.is_none());
    }

    #[tokio::test(start_paused = true)]
    async fn upgrade_preserves_pending_and_retrying_reports() {
        let mut state = Delivery::new();
        state.replace(sample(100));
        let start = Instant::now();
        state.cool_down(Duration::from_secs(300), false);
        state.cool_down(Duration::from_secs(60), false);
        assert_eq!(state.active.as_ref().unwrap().sent, 0);
        state.wait().await;
        assert_eq!(Instant::now() - start, Duration::from_secs(300));
        begin(&mut state);
        state.cool_down(Duration::from_secs(60), false);
        assert_eq!(state.active.as_ref().unwrap().sent, 1);
        state.cool_down(Duration::from_secs(60), true);
        assert!(state.active.is_none());
        assert_eq!(state.missed_reports, 0);
        state.replace(sample(160));
        state.cool_down(Duration::from_secs(60), true);
        assert_eq!(state.active.unwrap().report.at, 160);
    }

    #[tokio::test(start_paused = true)]
    async fn clock_wait_preserves_budget_and_limits_recheck_delay() {
        let mut attempt = Attempt::new(sample(200));
        attempt.begin(Duration::from_secs(30));
        assert!(attempt.defer_clock(1));
        assert_eq!(attempt.due - Instant::now(), Duration::from_secs(60));
        assert!(!attempt.defer_clock(198));
        assert_eq!(attempt.due - Instant::now(), Duration::from_secs(2));
        assert_eq!(attempt.sent, 1);
        assert_eq!(attempt.report.at, 200);
    }
}
