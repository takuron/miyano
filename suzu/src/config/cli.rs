use std::ffi::OsString;
use std::path::PathBuf;

const USAGE: &str =
    "Usage: miyanosuzu [--config <path>] [--sample-debug] [--insecure-report-debug]";

/// Options provided only on the command line.
// // 仅从命令行读取的启动选项。
#[derive(Default)]
pub(super) struct Options {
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
        } else {
            return Err(USAGE);
        }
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
