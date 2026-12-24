use super::board::BoardController;
use super::sampling::Sampling;
use super::schedule::until_next_tick;
use crate::config::Config;
use crate::data::{Snapshot, SnapshotStore};
use std::sync::Arc;
use std::thread;
use std::time::{Duration, Instant};

/// Runs the monotonic sampling and per-target preparation loop.
// // 运行使用单调时钟的常驻采样和分目标字段准备循环。
pub(crate) fn run(config: Config, store: Arc<SnapshotStore>) -> ! {
    let mut sampling = Sampling::new(config.interval, store);
    let mut boards: Vec<_> = config
        .boards
        .into_iter()
        .map(BoardController::new)
        .collect();
    if cfg!(debug_assertions) {
        eprintln!("miyanosuzu: 已加载 {} 个上报目标", boards.len());
    }
    let start = Instant::now();
    loop {
        let elapsed = start.elapsed();
        tick(elapsed, sampling.due(elapsed), &mut boards, || {
            sampling.observe()
        });
        // 工作结束后重新读钟，避免累积处理耗时。
        thread::sleep(until_next_tick(start.elapsed()));
    }
}

fn tick(
    elapsed: Duration,
    local_due: bool,
    boards: &mut [BoardController],
    mut observe: impl FnMut() -> Arc<Snapshot>,
) {
    // 本地时钟与汇报时钟不同步时按需补采，多个目标共用本轮同一个版本。
    let mut snapshot = local_due.then(&mut observe);
    for board in boards {
        if board.due(elapsed) {
            board.prepare(snapshot.get_or_insert_with(&mut observe));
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
    fn independent_targets_reuse_one_observation_and_skip_missed_ticks() {
        let mut local = Schedule::new(NonZeroU64::new(7).unwrap());
        let mut boards = [target(60, "net.tx_bytes"), target(90, "net.rx_bytes")];
        let mut observations = Vec::new();

        // 第 180 秒汇报同时到期，第 420 秒本地与目标同时到期，均只采一次。
        for sec in (0..=180).chain([420, 421]) {
            let elapsed = Duration::from_secs(sec);
            tick(elapsed, local.due(elapsed), &mut boards, || {
                observations.push(sec);
                let mut snapshot = Snapshot::default();
                snapshot.field("net.tx_bytes", Some(sec.to_string()));
                snapshot.field("net.rx_bytes", Some((sec * 2).to_string()));
                Arc::new(snapshot)
            });
            let tx = boards[0].latest();
            let rx = boards[1].latest();
            assert_eq!(tx.len(), 1);
            assert_eq!(rx.len(), 1);
            let (last_tx, last_rx) = if sec < 420 {
                (sec / 60 * 60, sec / 90 * 90)
            } else {
                (420, 420)
            };
            assert_eq!(tx["net.tx_bytes"].as_ref(), last_tx.to_string());
            assert_eq!(rx["net.rx_bytes"].as_ref(), (last_rx * 2).to_string());
        }
        let expected: Vec<_> = (0..=180)
            .filter(|s| s % 7 == 0 || s % 60 == 0 || s % 90 == 0)
            .chain([420])
            .collect();
        assert_eq!(observations, expected);
    }

    #[test]
    fn local_clock_runs_without_targets() {
        let mut calls = 0;
        for due in [true, false, true] {
            tick(Duration::ZERO, due, &mut [], || {
                calls += 1;
                Arc::new(Snapshot::default())
            });
        }
        assert_eq!(calls, 2);
    }
}
