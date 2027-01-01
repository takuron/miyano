CREATE TABLE probe_devices (
    device_uuid TEXT PRIMARY KEY CHECK (
        length(device_uuid) = 36 AND substr(device_uuid, 9, 1) = '-'
        AND substr(device_uuid, 14, 1) = '-' AND substr(device_uuid, 19, 1) = '-'
        AND substr(device_uuid, 24, 1) = '-' AND length(replace(device_uuid, '-', '')) = 32
        AND replace(device_uuid, '-', '') NOT GLOB '*[^0-9a-f]*'
    ),
    enabled INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0, 1)),
    expected_report_interval_s INTEGER NOT NULL DEFAULT 300 CHECK (expected_report_interval_s >= 60),
    -- 第 2 个周期后降级，离线阈值更晚，换算毫秒不能超出安全整数。
    offline_after_periods INTEGER NOT NULL DEFAULT 3 CHECK (
        offline_after_periods >= 3 AND offline_after_periods <= 9007199254740 / expected_report_interval_s
    ),
    name TEXT CHECK (name IS NULL OR length(trim(name)) > 0),
    description TEXT,
    group_name TEXT,
    region TEXT,
    location TEXT,
    provider TEXT,
    tags TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(tags) AND json_type(tags) = 'array'),
    sort_order INTEGER NOT NULL DEFAULT 0,
    visibility INTEGER NOT NULL DEFAULT 0 CHECK (visibility IN (0, 1, 2)),
    permissions INTEGER NOT NULL DEFAULT 0 CHECK (permissions IN (0, 1, 2, 3, 4, 5, 6)),
    whitelist TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(whitelist) AND json_type(whitelist) = 'array'),
    blacklist TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(blacklist) AND json_type(blacklist) = 'array'),
    asset_metadata TEXT CHECK (asset_metadata IS NULL OR (json_valid(asset_metadata) AND json_type(asset_metadata) = 'object')),
    revision INTEGER NOT NULL DEFAULT 1 CHECK (revision >= 1),
    updated_at INTEGER NOT NULL DEFAULT (unixepoch()) CHECK (updated_at >= 0),
    inspection_from_ms INTEGER NOT NULL DEFAULT 0,
    history_revision INTEGER NOT NULL DEFAULT 0,
    CHECK (visibility = 0 OR name IS NOT NULL)
) STRICT, WITHOUT ROWID;

CREATE TABLE probe_latest (
    device_uuid TEXT PRIMARY KEY REFERENCES probe_devices(device_uuid) ON DELETE CASCADE,
    status INTEGER CHECK (status IN (0, 4, 8)),
    reported_at INTEGER CHECK (reported_at BETWEEN 1 AND 9007199254740991),
    received_ms INTEGER CHECK (received_ms >= 0),
    edge_at_ms INTEGER CHECK (edge_at_ms >= 0),
    edge_source TEXT CHECK (edge_source IN ('post', 'upgrade')),
    t1 INTEGER CHECK (t1 >= 0),
    t2 INTEGER CHECK (t2 >= 0),
    t3 INTEGER CHECK (t3 >= 0),
    revision INTEGER NOT NULL DEFAULT 0 CHECK (revision >= 0),
    write_token TEXT,
    tx_total_bytes TEXT NOT NULL DEFAULT '0' CHECK (
        tx_total_bytes = '0' OR (tx_total_bytes GLOB '[1-9]*' AND tx_total_bytes NOT GLOB '*[^0-9]*')
    ),
    rx_total_bytes TEXT NOT NULL DEFAULT '0' CHECK (
        rx_total_bytes = '0' OR (rx_total_bytes GLOB '[1-9]*' AND rx_total_bytes NOT GLOB '*[^0-9]*')
    ),
    traffic_state TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(traffic_state) AND json_type(traffic_state) = 'object'),
    summary TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(summary) AND json_type(summary) = 'object'),
    sys TEXT CHECK (sys IS NULL OR (json_valid(sys) AND json_type(sys) = 'object')),
    platform TEXT CHECK (platform IS NULL OR (json_valid(platform) AND json_type(platform) = 'object')),
    agent TEXT CHECK (agent IS NULL OR (json_valid(agent) AND json_type(agent) = 'object')),
    cpu TEXT CHECK (cpu IS NULL OR (json_valid(cpu) AND json_type(cpu) = 'object')),
    mem TEXT CHECK (mem IS NULL OR (json_valid(mem) AND json_type(mem) = 'object')),
    disk TEXT CHECK (disk IS NULL OR (json_valid(disk) AND json_type(disk) = 'object')),
    net TEXT CHECK (net IS NULL OR (json_valid(net) AND json_type(net) = 'object')),
    latency TEXT CHECK (latency IS NULL OR (json_valid(latency) AND json_type(latency) = 'object')),
    gpu TEXT CHECK (gpu IS NULL OR (json_valid(gpu) AND json_type(gpu) = 'object')),
    power TEXT CHECK (power IS NULL OR (json_valid(power) AND json_type(power) = 'object')),
    runtime TEXT CHECK (runtime IS NULL OR (json_valid(runtime) AND json_type(runtime) = 'object')),
    service TEXT CHECK (service IS NULL OR (json_valid(service) AND json_type(service) = 'object')),
    virt TEXT CHECK (virt IS NULL OR (json_valid(virt) AND json_type(virt) = 'object')),
    web TEXT CHECK (web IS NULL OR (json_valid(web) AND json_type(web) = 'object')),
    data_services TEXT CHECK (data_services IS NULL OR (json_valid(data_services) AND json_type(data_services) = 'object')),
    ops TEXT CHECK (ops IS NULL OR (json_valid(ops) AND json_type(ops) = 'object')),
    extra TEXT CHECK (extra IS NULL OR (json_valid(extra) AND json_type(extra) = 'object')),
    CHECK (json_type(net, '$."net.tx_total_bytes"') IS NULL OR
           (json_type(net, '$."net.tx_total_bytes"') = 'text'
            AND json_extract(net, '$."net.tx_total_bytes"') = tx_total_bytes)),
    CHECK (json_type(net, '$."net.rx_total_bytes"') IS NULL OR
           (json_type(net, '$."net.rx_total_bytes"') = 'text'
            AND json_extract(net, '$."net.rx_total_bytes"') = rx_total_bytes)),
    CHECK ((status IS NULL) = (reported_at IS NULL)),
    CHECK ((reported_at IS NULL) = (received_ms IS NULL)),
    CHECK ((edge_at_ms IS NULL) = (edge_source IS NULL)),
    CHECK ((edge_at_ms IS NULL) = (json_type(latency, '$."edge.rtt_ms"') IS NULL)),
    CHECK (edge_at_ms IS NULL OR (json_type(latency, '$."edge.rtt_ms"') IN ('integer', 'real')
           AND json_extract(latency, '$."edge.rtt_ms"') >= 0)),
    CHECK (t2 IS NULL OR (t1 IS NOT NULL AND t1 >= t2)),
    CHECK (t3 IS NULL OR (t2 IS NOT NULL AND t2 >= t3))
) STRICT, WITHOUT ROWID;

CREATE TABLE probe_history (
    device_uuid TEXT NOT NULL REFERENCES probe_devices(device_uuid) ON DELETE CASCADE,
    slot INTEGER NOT NULL CHECK (slot BETWEEN 0 AND 43199),
    reported_at INTEGER NOT NULL CHECK (reported_at BETWEEN 1 AND 9007199254740991),
    status INTEGER NOT NULL CHECK (status IN (0, 4, 8)),
    sys TEXT CHECK (sys IS NULL OR (json_valid(sys) AND json_type(sys) = 'object')),
    platform TEXT CHECK (platform IS NULL OR (json_valid(platform) AND json_type(platform) = 'object')),
    agent TEXT CHECK (agent IS NULL OR (json_valid(agent) AND json_type(agent) = 'object')),
    cpu TEXT CHECK (cpu IS NULL OR (json_valid(cpu) AND json_type(cpu) = 'object')),
    mem TEXT CHECK (mem IS NULL OR (json_valid(mem) AND json_type(mem) = 'object')),
    disk TEXT CHECK (disk IS NULL OR (json_valid(disk) AND json_type(disk) = 'object')),
    net TEXT CHECK (net IS NULL OR (json_valid(net) AND json_type(net) = 'object')),
    latency TEXT CHECK (latency IS NULL OR (json_valid(latency) AND json_type(latency) = 'object')),
    gpu TEXT CHECK (gpu IS NULL OR (json_valid(gpu) AND json_type(gpu) = 'object')),
    power TEXT CHECK (power IS NULL OR (json_valid(power) AND json_type(power) = 'object')),
    runtime TEXT CHECK (runtime IS NULL OR (json_valid(runtime) AND json_type(runtime) = 'object')),
    service TEXT CHECK (service IS NULL OR (json_valid(service) AND json_type(service) = 'object')),
    virt TEXT CHECK (virt IS NULL OR (json_valid(virt) AND json_type(virt) = 'object')),
    web TEXT CHECK (web IS NULL OR (json_valid(web) AND json_type(web) = 'object')),
    data_services TEXT CHECK (data_services IS NULL OR (json_valid(data_services) AND json_type(data_services) = 'object')),
    ops TEXT CHECK (ops IS NULL OR (json_valid(ops) AND json_type(ops) = 'object')),
    extra TEXT CHECK (extra IS NULL OR (json_valid(extra) AND json_type(extra) = 'object')),
    CHECK ((json_type(net, '$.u') IS NULL AND json_type(net, '$.us') IS NULL)
        OR (json_type(net, '$.u') IS 'text' AND json_type(net, '$.us') IS 'integer'
            AND (json_extract(net, '$.u') = '0' OR (json_extract(net, '$.u') GLOB '[1-9]*'
                 AND json_extract(net, '$.u') NOT GLOB '*[^0-9]*'))
            AND json_extract(net, '$.us') BETWEEN 1 AND reported_at)),
    CHECK ((json_type(net, '$.d') IS NULL AND json_type(net, '$.ds') IS NULL)
        OR (json_type(net, '$.d') IS 'text' AND json_type(net, '$.ds') IS 'integer'
            AND (json_extract(net, '$.d') = '0' OR (json_extract(net, '$.d') GLOB '[1-9]*'
                 AND json_extract(net, '$.d') NOT GLOB '*[^0-9]*'))
            AND json_extract(net, '$.ds') BETWEEN 1 AND reported_at)),
    PRIMARY KEY (device_uuid, slot),
    CHECK (slot = (reported_at / 60) % 43200)
) STRICT, WITHOUT ROWID;

CREATE TABLE probe_credentials (
    device_uuid TEXT PRIMARY KEY REFERENCES probe_devices(device_uuid) ON DELETE CASCADE,
    psk_encrypted BLOB NOT NULL CHECK (length(psk_encrypted) = 48),
    nonce BLOB NOT NULL CHECK (length(nonce) = 12),
    key_version INTEGER NOT NULL CHECK (key_version > 0),
    revision INTEGER NOT NULL DEFAULT 1 CHECK (revision > 0),
    created_at INTEGER NOT NULL CHECK (created_at >= 0),
    updated_at INTEGER NOT NULL CHECK (updated_at >= created_at),
    UNIQUE (key_version, nonce)
) STRICT, WITHOUT ROWID;

CREATE TABLE board_settings (
    category TEXT NOT NULL CHECK (length(category) > 0),
    key TEXT NOT NULL CHECK (length(key) > 0),
    value TEXT NOT NULL CHECK (json_valid(value) AND json_type(value) <> 'null'),
    revision INTEGER NOT NULL DEFAULT 1 CHECK (revision > 0),
    updated_at INTEGER NOT NULL CHECK (updated_at >= 0),
    PRIMARY KEY (category, key)
) STRICT, WITHOUT ROWID;

CREATE TABLE http_checks (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    public_id TEXT NOT NULL UNIQUE,
    name TEXT NOT NULL,
    description TEXT,
    url TEXT NOT NULL,
    enabled INTEGER NOT NULL CHECK (enabled IN (0, 1)),
    activated_ms INTEGER NOT NULL CHECK (activated_ms >= 0),
    interval_s INTEGER NOT NULL CHECK (interval_s >= 60),
    style INTEGER NOT NULL CHECK (style IN (0, 101, 102)),
    visibility INTEGER NOT NULL DEFAULT 0 CHECK (visibility IN (0, 1, 2)),
    sort_order INTEGER NOT NULL DEFAULT 0,
    revision INTEGER NOT NULL DEFAULT 1 CHECK (revision > 0)
) STRICT;

CREATE INDEX http_checks_order ON http_checks(sort_order, public_id);
CREATE INDEX http_checks_visible ON http_checks(visibility, sort_order, public_id);

CREATE TABLE http_check_logs (
    check_id INTEGER NOT NULL REFERENCES http_checks(id) ON DELETE CASCADE,
    slot INTEGER NOT NULL CHECK (slot BETWEEN 0 AND 43200),
    observed_at INTEGER NOT NULL CHECK (observed_at > 0),
    status INTEGER NOT NULL CHECK (status IN (0, 4, 8)),
    http_code INTEGER CHECK (http_code BETWEEN 100 AND 599),
    PRIMARY KEY (check_id, slot),
    CHECK (slot = (observed_at / 60) % 43201)
) STRICT, WITHOUT ROWID;
