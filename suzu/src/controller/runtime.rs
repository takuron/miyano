use super::board::BoardController;
use super::sampling::Sampling;
use super::schedule::until_next_tick;
use crate::config::Config;
use crate::console;
use crate::data::SnapshotStore;
use std::io;
use std::sync::Arc;
use std::thread;
use std::time::{Duration, Instant};

/// Runs the monotonic sampling and per-target preparation loop.
///
/// # Errors
/// Returns a write error if the requested console output fails.
// // 运行使用单调时钟的常驻采样和分目标字段准备循环。
// //
// // # 错误
// // 启用调试输出后，写入失败时返回对应错误。
pub(crate) fn run(config: Config, store: Arc<SnapshotStore>, started: Instant) -> io::Result<()> {
    let mut sampling = Sampling::new(config.interval, config.network, Arc::clone(&store), started);
    let mut boards: Vec<_> = config
        .boards
        .into_iter()
        .map(BoardController::new)
        .collect();
    let start = Instant::now();
    loop {
        let elapsed = start.elapsed();
        if sampling.tick(elapsed) && config.sample_debug {
            // 发布后再读取同一版本，终端写入期间不持有快照锁。
            let snapshot = store.latest();
            console::write_snapshot(io::stdout().lock(), elapsed, &snapshot)?;
        }
        prepare_due(elapsed, &mut boards, &store);
        // 工作结束后重新读钟，避免累积处理耗时。
        thread::sleep(until_next_tick(start.elapsed()));
    }
}

fn prepare_due(elapsed: Duration, boards: &mut [BoardController], store: &SnapshotStore) {
    // 汇报时钟只读缓存，同刻到期的目标共用同一版本。
    let mut snapshot = None;
    for board in boards {
        if board.due(elapsed) {
            board.prepare(snapshot.get_or_insert_with(|| store.latest()));
        }
    }
}

#[cfg(test)]
mod tests {
    use super::super::schedule::Schedule;
    use super::*;
    use crate::config::BoardSettings;
    use crate::report::{Policy, Template};
    use std::num::NonZeroU64;

    fn target(seconds: u64, key: &str) -> BoardController {
        BoardController::new(BoardSettings {
            report_interval: NonZeroU64::new(seconds).unwrap(),
            policy: Policy::new(Template::None, [key.into()].into(), Default::default()),
        })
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
            prepare_due(elapsed, &mut boards, &store);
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
