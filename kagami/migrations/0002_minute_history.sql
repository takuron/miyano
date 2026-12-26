-- 保留原始汇报秒和所有历史分类。旧五分钟槽的周期同为 30 天，重算后不会撞槽。
CREATE TABLE probe_history_minute (
    device_uuid TEXT NOT NULL REFERENCES probe_latest(device_uuid) ON DELETE CASCADE,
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

INSERT INTO probe_history_minute (
    device_uuid, slot, reported_at, status, sys, platform, agent, cpu, mem, disk, net, latency,
    gpu, power, runtime, service, virt, web, data_services, ops, extra
)
SELECT device_uuid, (reported_at / 60) % 43200, reported_at, status, sys, platform, agent,
       cpu, mem, disk, net, latency, gpu, power, runtime, service, virt, web, data_services, ops, extra
FROM probe_history;

DROP TABLE probe_history;
ALTER TABLE probe_history_minute RENAME TO probe_history;
