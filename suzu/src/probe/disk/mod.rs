#[cfg(target_os = "linux")]
mod linux;
#[cfg(not(target_os = "linux"))]
mod portable;

use crate::data::{Snapshot, count, percent, rate};
use std::collections::BTreeMap;
use std::time::Instant;

#[derive(Default)]
struct Capacity {
    used: u64,
    available: u64,
    inode: Option<(u64, u64)>,
}

impl Capacity {
    fn add(&mut self, used: u64, available: u64) -> Option<()> {
        self.used = self.used.checked_add(used)?;
        self.available = self.available.checked_add(available)?;
        Some(())
    }

    #[cfg(unix)]
    fn blocks(&mut self, blocks: u64, free: u64, available: u64, size: u64) -> Option<()> {
        if size == 0 || available > free {
            return None;
        }
        let used = blocks.checked_sub(free)?.checked_mul(size)?;
        self.add(used, available.checked_mul(size)?)
    }

    #[cfg(unix)]
    fn inodes(&mut self, files: u64, free: u64) {
        if files > 0
            && let Some(used) = files.checked_sub(free)
            && self.inode.is_none_or(|(old, total)| {
                used as u128 * total as u128 > old as u128 * files as u128
            })
        {
            self.inode = Some((used, files));
        }
    }

    #[cfg(unix)]
    fn filesystem(&mut self, path: &std::path::Path) -> Option<()> {
        let v = nix::sys::statvfs::statvfs(path).ok()?;
        self.blocks(
            v.blocks() as u64,
            v.blocks_free() as u64,
            v.blocks_available() as u64,
            v.fragment_size() as u64,
        )?;
        self.inodes(v.files() as u64, v.files_free() as u64);
        Some(())
    }

    fn write(self, out: &mut Snapshot) {
        if let Some((used, total)) = self.inode {
            out.field("disk.inode_used_pct", percent(used.into(), total.into()));
        }
        if let Some(total) = self.used.checked_add(self.available)
            && total > 0
        {
            out.field("disk.total_bytes", count(total));
            out.field("disk.used_bytes", count(self.used));
            out.field("disk.available_bytes", count(self.available));
            out.field("disk.used_pct", percent(self.used.into(), total.into()));
        }
    }
}

// 按设备保存读写字节数，Linux 另存完成次数及累计耗时。
#[derive(Default)]
struct Io {
    bytes: [u128; 2],
    #[cfg(target_os = "linux")]
    operations: [u64; 2],
    #[cfg(target_os = "linux")]
    millis: [u64; 2],
}
type Devices = BTreeMap<String, Io>;

/// Holds a single generation of per-device I/O counters.
// // 仅保留一轮各设备 IO 计数作为差分基线。
#[derive(Default)]
pub(super) struct Disk {
    previous: Option<(Instant, Devices)>,
}

impl Disk {
    fn update(&mut self, out: &mut Snapshot, current: Option<Devices>, now: Instant) {
        let previous = std::mem::replace(&mut self.previous, current.map(|v| (now, v)));
        let (Some((then, old)), Some((_, new))) = (previous, &self.previous) else {
            return;
        };
        if new.is_empty() || new.keys().ne(old.keys()) || now <= then {
            return;
        }
        let elapsed = now.duration_since(then);
        let mut bytes = [0u128; 2];
        #[cfg(target_os = "linux")]
        let mut operations = [0u128; 2];
        #[cfg(target_os = "linux")]
        let mut millis = 0u128;
        // 先逐盘相减，避免汇总掩盖计数回退。失效时已保存下一轮基线。
        for (id, n) in new {
            let p = &old[id];
            for i in 0..2 {
                let Some(delta) = n.bytes[i].checked_sub(p.bytes[i]) else {
                    return;
                };
                bytes[i] += delta;
                #[cfg(target_os = "linux")]
                {
                    let Some(ops) = n.operations[i].checked_sub(p.operations[i]) else {
                        return;
                    };
                    let Some(ms) = n.millis[i].checked_sub(p.millis[i]) else {
                        return;
                    };
                    operations[i] += ops as u128;
                    millis += ms as u128;
                }
            }
        }
        out.field("disk.read_bytes_per_s", rate(bytes[0], elapsed));
        out.field("disk.write_bytes_per_s", rate(bytes[1], elapsed));
        #[cfg(target_os = "linux")]
        {
            out.field("disk.read_iops", rate(operations[0], elapsed));
            out.field("disk.write_iops", rate(operations[1], elapsed));
            out.field(
                "disk.await_ms",
                crate::data::ratio(millis, operations[0] + operations[1], 3),
            );
        }
    }
}

#[cfg(all(test, unix))]
mod tests {
    use super::*;
    #[test]
    fn weights_capacity_excludes_reserved_space_and_takes_peak_inodes() {
        let mut c = Capacity::default();
        c.blocks(110, 60, 50, 1024).unwrap();
        c.blocks(900, 900, 900, 1024).unwrap();
        c.inodes(100, 25);
        c.inodes(1000, 500);
        c.inodes(0, 0);
        let mut out = Snapshot::default();
        c.write(&mut out);
        assert_eq!(&*out.fields()["disk.total_bytes"], "1024000");
        assert_eq!(&*out.fields()["disk.used_pct"], "5");
        assert_eq!(&*out.fields()["disk.inode_used_pct"], "75");
        assert!(Capacity::default().blocks(1, 2, 0, 1).is_none());
        assert!(Capacity::default().blocks(u64::MAX, 0, 0, 2).is_none());
    }
}
