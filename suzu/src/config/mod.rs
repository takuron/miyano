mod cli;
mod network;
mod path;
mod settings;

pub(crate) use cli::{Action, USAGE};
pub(crate) use settings::{BoardSettings, Config, Endpoint};

/// Loads the sampling configuration from the selected TOML file.
///
/// # Errors
/// Returns a redacted error for invalid arguments, unreadable files or invalid settings.
// // 从选定的 TOML 文件读取采样配置。
// //
// // # 错误
// // 参数错误、文件不可读或配置无效时返回脱敏错误。
pub(crate) fn load() -> Result<(Config, Action), String> {
    let options = cli::parse(std::env::args_os().skip(1))?;
    // 单次检查显式路径时禁止回退，避免验证了另一份配置或连到其他目标。
    let (path, source) = match options.path {
        Some(path) if options.action != Action::Run => {
            let source = std::fs::read_to_string(&path).map_err(|e| {
                format!(
                    "Cannot read configuration file {}: {}",
                    path.display(),
                    e.kind()
                )
            })?;
            (path, source)
        }
        path => path::read(path)?,
    };
    let mut config = parse_file(&path, &source, options.insecure)?;
    if options.insecure {
        eprintln!(
            "WARNING: Insecure reporting enabled. HTTP is allowed and TLS certificates are not verified."
        );
    }
    config.sample_debug = options.sample_debug;
    Ok((config, options.action))
}

fn parse_file(path: &std::path::Path, source: &str, insecure: bool) -> Result<Config, String> {
    let mut config = settings::parse_with_transport(source, insecure)
        .map_err(|err| format!("Invalid configuration in {}: {err}", path.display()))?;
    if let Some(file) = &mut config.status_file
        && file.is_relative()
        && let Some(parent) = path.parent()
    {
        *file = parent.join(&*file);
    }
    Ok(config)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::path::Path;

    #[test]
    fn status_file_is_opt_in_and_relative_to_toml() {
        let load = |settings: &str| {
            parse_file(
                Path::new("etc/config.toml"),
                &format!("config_version=1\n[status_file]\n{settings}"),
                false,
            )
        };
        assert!(load("directory='state'").unwrap().status_file.is_none());
        assert_eq!(
            load("enabled=true\ndirectory='state'")
                .unwrap()
                .status_file
                .as_deref(),
            Some(Path::new("etc/state/status.json"))
        );
        for bad in [
            "enabled=true",
            "enabled=true\ndirectory=' '",
            "enabled=1",
            "directory=false",
            "extra=1",
        ] {
            assert!(load(bad).is_err());
        }
    }
}
