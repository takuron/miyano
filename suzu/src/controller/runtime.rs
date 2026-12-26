use super::board::BoardController;
use super::sampling::Sampling;
use crate::config::Config;
use crate::console;
use crate::data::SnapshotStore;
use std::io;
use std::sync::Arc;
use std::time::{Duration, Instant};

/// Runs the monotonic sampling and per-target preparation loop.
///
/// # Errors
/// Returns network runtime startup or console output errors.
// // 运行使用单调时钟的常驻采样和分目标字段准备循环。
// //
// // # 错误
// // 返回网络运行时启动或终端输出错误。
pub(crate) fn run(config: Config, store: Arc<SnapshotStore>, started: Instant) -> io::Result<()> {
    let mut sampling = Sampling::new(
        config.interval,
        config.network,
        config.status_file,
        Arc::clone(&store),
        started,
    );
    // 采样留在主线程，所有目标共用一个异步网络线程。纯采集模式不启动运行时。
    let mut boards = Vec::new();
    let runtime;
    if !config.boards.is_empty() {
        runtime = tokio::runtime::Builder::new_multi_thread()
            .worker_threads(1)
            .enable_all()
            .build()?;
        for (i, settings) in config.boards.into_iter().enumerate() {
            boards.push(BoardController::start(settings, &runtime, i + 1));
        }
    }
    let start = Instant::now();
    loop {
        let elapsed = start.elapsed();
        if sampling.tick(elapsed) && config.sample_debug {
            // 发布后再读取同一版本，终端写入期间不持有快照锁。
            let snapshot = store.latest();
            console::write_snapshot(io::stdout().lock(), elapsed, &snapshot)?;
        }
        let at = crate::protocol::now();
        prepare_due(elapsed, at, &mut boards, sampling.report_store());
        let next = boards
            .iter()
            .map(|b| b.next(elapsed, at))
            .fold(sampling.next(), Duration::min);
        // 工作结束后重新读钟，避免累积处理耗时。
        std::thread::sleep(next.saturating_sub(start.elapsed()));
    }
}

fn prepare_due(
    elapsed: Duration,
    at: u64,
    boards: &mut [BoardController],
    store: Option<&SnapshotStore>,
) {
    // 汇报时钟只读缓存，同刻到期的目标共用同一版本。
    let mut snapshot = None;
    for board in boards {
        // 无可用快照也要消费到期事件，避免空转。
        if board.due(elapsed, at)
            && let Some(store) = store
        {
            board.prepare(snapshot.get_or_insert_with(|| store.latest()), at);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::super::schedule::Schedule;
    use super::*;

    use crate::report::{Policy, Template};
    use std::num::NonZeroU64;

    fn target(seconds: u64, key: &str) -> BoardController {
        BoardController::test_clock(
            NonZeroU64::new(seconds).unwrap(),
            Policy::new(Template::None, [key.into()].into(), Default::default()),
        )
    }

    #[test]
    fn a_short_wall_clock_interval_delays_but_does_not_skip_a_period() {
        let mut board = target(60, "agent.sampled_at");
        assert!(board.due(Duration::ZERO, 100));
        board.prepare(&Default::default(), 100);
        assert!(!board.due(Duration::from_secs(60), 159));
        assert_eq!(
            board.next(Duration::from_secs(60), 159),
            Duration::from_secs(61)
        );
        assert!(board.due(Duration::from_secs(61), 160));
    }

    #[test]
    fn skipped_sample_consumes_due_event_without_publishing_a_report() {
        let mut boards = [target(60, "message")];
        prepare_due(Duration::ZERO, 100, &mut boards, None);
        assert_eq!(boards[0].next(Duration::ZERO, 100), Duration::from_secs(60));
        let store = SnapshotStore::default();
        prepare_due(Duration::from_secs(60), 160, &mut boards, Some(&store));
        assert!(boards[0].latest().is_empty());
    }

    #[test]
    fn targets_read_last_published_version_between_local_ticks() {
        let mut local = Schedule::new(NonZeroU64::new(7).unwrap());
        let store = SnapshotStore::default();
        let mut boards = [
            target(60, "agent.sampled_at"),
            target(90, "agent.sampled_at"),
        ];
        for sec in 0..=180 {
            let elapsed = Duration::from_secs(sec);
            if local.due(elapsed) {
                let mut snapshot = crate::data::Snapshot::default();
                snapshot.field("agent.sampled_at", Some(sec.to_string()));
                store.publish(snapshot);
            }
            prepare_due(elapsed, 100 + sec, &mut boards, Some(&store));
            for (board, period) in boards.iter().zip([60, 90]) {
                let expected = sec / period * period / 7 * 7;
                assert_eq!(
                    board.latest()["agent.sampled_at"].as_ref(),
                    expected.to_string()
                );
            }
        }
    }
}
