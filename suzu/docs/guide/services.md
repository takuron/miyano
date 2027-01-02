# Suzu 系统服务部署建议

**仅供部署规划。** 本文没有增加服务安装器、后台化、原生 Windows 服务入口或信号处理。Suzu 仍为前台常驻进程。以下示例尚未在目标系统实测。

## 通用步骤

1. 建立专用非特权账户。程序由部署者管理，运行账户只读配置。配置含每个目标独立的 PSK 和入口，限制目录和文件权限，禁止通过命令行传递凭证。
2. 使用绝对路径。先以运行账户执行 [单次检查](config.md#单次操作)，核对路径、网卡、状态文件和接入。服务模式不启用采集调试或不安全传输。
3. 用系统服务管理器托管进程并记录标准错误。配置更改后检查再重启。当前程序重启会重建流量基线并立即尝试首报，建议重启间隔至少 60 秒。进程退出不自动声明离线，不能保证在途报告已经确认。
4. 升级时备份配置，先停服务，替换程序并校验，再启动和检查 Board 最近接收时间。卸载时先停用服务，配置文件是否删除单独确认。

## Linux 与 ARM64

选择匹配架构的程序。以下为 systemd 的 miyanosuzu.service 示例，需事先创建 miyanosuzu 账户并授予读取配置及状态文件的权限。

```ini
[Unit]
Description=MiyaNoSuzu monitoring agent
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
User=miyanosuzu
Group=miyanosuzu
ExecStartPre=/usr/local/bin/miyanosuzu --check-config --config /etc/miyanosuzu/config.toml
ExecStart=/usr/local/bin/miyanosuzu --config /etc/miyanosuzu/config.toml
Restart=on-failure
RestartSec=65
NoNewPrivileges=true
UMask=0077

[Install]
WantedBy=multi-user.target
```

由部署者安装单元后执行 `systemctl daemon-reload` 和 `systemctl enable --now miyanosuzu.service`。查看 `systemctl status miyanosuzu.service` 和 `journalctl -u miyanosuzu.service`。维护时使用 stop、start 或 restart。容器中应核对挂载、网络命名空间和 cgroup 范围，不能默认把容器观测当成宿主机。

## Windows

建议使用支持前台控制台程序的服务托管器，分别配置程序、参数、低权限运行账户、失败重启延迟和日志轮换。不要直接把当前 exe 注册为原生服务。示例检查命令在 PowerShell 中运行。

```powershell
& 'C:\Program Files\MiyaNoSuzu\miyanosuzu.exe' --check-config --config "$env:ProgramData\miyanosuzu\config.toml"
```

服务运行身份与交互用户不同。核对 ProgramData 目录 ACL、状态文件读权限和程序路径引号。只向服务账户授予必需权限。

## macOS 与 FreeBSD

macOS 系统级 launchd 任务建议使用 LaunchDaemons，将 ProgramArguments 分为程序绝对路径、--config 和配置绝对路径三个元素，指定 UserName、RunAtLoad、失败重启策略、ThrottleInterval 和标准错误路径。使用 launchctl 查看任务状态。

FreeBSD 可在 rc.d 中由 daemon 托管前台进程，设置运行账户、独立 PID 文件、绝对配置路径、退出后重启延迟和日志轮换。启用前检查所需文件系统和网络已就绪。以上系统均需分别验收启动、停止、更新、重启后首报及权限不足时的行为。
