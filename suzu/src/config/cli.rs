use std::ffi::OsString;
use std::path::PathBuf;

/// Command line syntax.
// // 命令行用法。
pub(crate) const USAGE: &str = "Usage: miyanosuzu [--config <path>] [--insecure-report-debug] [--sample-debug | --check-config | --sample-once | --list-interfaces | --check-status | --test-board]
       miyanosuzu --help | --version
--check-config     Validate configuration without sending reports.
--check-status     Validate the configured status file.
--sample-once      Print one full local snapshot and exit.
--list-interfaces  Show local interfaces and selection.
--test-board       Check WSS upgrades or POST routes without a report.
--sample-debug     Print full local snapshots while running.
--insecure-report-debug  Disable TLS verification for isolated tests.";

/// Single operation selected at startup.
// // 启动时选择的单一操作。
#[derive(Default, PartialEq, Eq)]
pub(crate) enum Action {
    /// Run the scheduler.
    // // 持续调度。
    #[default]
    Run,
    /// Check the selected configuration.
    // // 检查选定的配置。
    Check,
    /// Print one snapshot.
    // // 打印一次快照。
    Once,
    /// List network interfaces.
    // // 列出网卡。
    Interfaces,
    /// Validate the status declaration.
    // // 验证状态声明。
    Status,
    /// Test transport without sending reports.
    // // 不发报告，仅测试传输。
    Test,
}

/// Options provided only on the command line.
// // 仅从命令行读取的启动选项。
#[derive(Default)]
pub(super) struct Options {
    /// One-shot mode or continuous reporting.
    // // 单次操作或持续汇报。
    pub(super) action: Action,
    /// Optional first candidate for the configuration file.
    // // 可选的首选配置文件路径。
    pub(super) path: Option<PathBuf>,
    /// Print each locally published snapshot.
    // // 输出每轮已发布的本地快照。
    pub(super) sample_debug: bool,
    /// Allow untrusted TLS and plaintext reporting for local tests.
    // // 允许本地测试使用不受信任的 TLS 和明文汇报。
    pub(super) insecure: bool,
}

/// Parses options in either order, excluding the program name.
///
/// # Errors
/// Returns usage information for missing, duplicate or unexpected arguments.
// // 按任意顺序解析程序名之后的选项。
// //
// // # 错误
// // 参数缺失、重复或无法识别时返回用法。
pub(super) fn parse(mut args: impl Iterator<Item = OsString>) -> Result<Options, &'static str> {
    let mut options = Options::default();
    while let Some(flag) = args.next() {
        if (flag == "--sample-debug" || flag == "--采集Debug") && !options.sample_debug {
            options.sample_debug = true;
        } else if flag == "--insecure-report-debug" && !options.insecure {
            options.insecure = true;
        } else if flag == "--config" && options.path.is_none() {
            let path = args.next().ok_or(USAGE)?;
            if path.is_empty() || path.as_encoded_bytes().starts_with(b"--") {
                return Err(USAGE);
            }
            options.path = Some(path.into());
        } else if options.action == Action::Run {
            options.action = match flag.to_str() {
                Some("--check-config") => Action::Check,
                Some("--sample-once") => Action::Once,
                Some("--check-status") => Action::Status,
                Some("--list-interfaces") => Action::Interfaces,
                Some("--test-board") => Action::Test,
                _ => return Err(USAGE),
            };
        } else {
            return Err(USAGE);
        }
    }
    if options.sample_debug && options.action != Action::Run {
        return Err(USAGE);
    }
    Ok(options)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn options(args: &[&str]) -> Result<Options, &'static str> {
        parse(args.iter().map(OsString::from))
    }

    #[test]
    fn sample_debug_is_opt_in_and_independent_of_config_order() {
        let defaults = options(&[]).unwrap();
        assert!(!defaults.sample_debug && !defaults.insecure);
        assert!(options(&["--insecure-report-debug"]).unwrap().insecure);
        assert!(options(&["--insecure-report-debug", "--insecure-report-debug"]).is_err());
        assert!(defaults.path.is_none());
        assert!(!options(&["--config", "local.toml"]).unwrap().sample_debug);
        let debug = options(&["--sample-debug"]).unwrap();
        assert!(debug.sample_debug);
        assert!(debug.path.is_none());
        for args in [
            ["--config", "local.toml", "--sample-debug"],
            ["--sample-debug", "--config", "local.toml"],
            ["--采集Debug", "--config", "local.toml"],
        ] {
            let parsed = options(&args).unwrap();
            assert!(parsed.sample_debug);
            assert_eq!(parsed.path, Some("local.toml".into()));
        }
    }

    #[test]
    fn commands_are_exclusive() {
        for flag in [
            "--check-config",
            "--sample-once",
            "--list-interfaces",
            "--check-status",
            "--test-board",
        ] {
            assert!(options(&[flag, "--config", "x"]).is_ok());
            assert!(options(&[flag, "--sample-debug"]).is_err());
            assert!(options(&[flag, "--sample-once"]).is_err());
        }
    }

    #[test]
    fn rejects_missing_duplicate_and_unexpected_arguments() {
        assert!(USAGE.is_ascii());
        for args in [
            &["--config"][..],
            &["--config", ""],
            &["--config", "--sample-debug"],
            &["--config", "x", "--config", "y"],
            &["--sample-debug", "--sample-debug"],
            &["--sample-debug", "true"],
            &["--采集Debug", "--sample-debug"],
            &["--debug"],
            &["--other", "x"],
            &["--config", "x", "y"],
        ] {
            assert_eq!(options(args).err(), Some(USAGE));
        }
    }
}
