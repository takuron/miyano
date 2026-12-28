-- 只从启用巡查或最近一次修改巡查规则起补点。旧库不回填迁移前的缺口。
ALTER TABLE probe_devices ADD COLUMN inspection_from_ms INTEGER NOT NULL DEFAULT 0;
ALTER TABLE probe_devices ADD COLUMN history_revision INTEGER NOT NULL DEFAULT 0;
UPDATE probe_devices SET inspection_from_ms=CAST(round(unixepoch('subsec')*1000) AS INTEGER);

-- 仅超时区间需要进度。恢复时冻结截止时间，已确认的积压仍能分批完成。
CREATE TABLE probe_inspections (
    device_uuid TEXT NOT NULL REFERENCES probe_devices(device_uuid) ON DELETE CASCADE,
    received_ms INTEGER NOT NULL,
    from_ms INTEGER NOT NULL,
    period_ms INTEGER NOT NULL CHECK (period_ms >= 60000),
    offline_after INTEGER NOT NULL CHECK (offline_after >= 3),
    status INTEGER NOT NULL CHECK (status IN (0,4)),
    closed_ms INTEGER,
    next_k INTEGER NOT NULL CHECK (next_k >= 1),
    batch_start INTEGER,
    batch_id TEXT,
    PRIMARY KEY (device_uuid, received_ms)
) STRICT, WITHOUT ROWID;
