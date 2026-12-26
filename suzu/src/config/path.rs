use std::{env, fs, io, path::PathBuf};

/// Reads the first available file and returns its path and UTF-8 contents.
///
/// # Errors
/// Only missing files allow fallback to a lower-priority path.
// // 读取首个可用文件，返回路径和 UTF-8 内容。
// //
// // # 错误
// // 只有文件缺失时才尝试下一路径，其他读取错误直接返回。
pub(super) fn read(explicit: Option<PathBuf>) -> Result<(PathBuf, String), String> {
    load_from(explicit, system_path(), env::current_exe)
}

fn system_path() -> PathBuf {
    let base = if cfg!(windows) {
        env::var_os("ProgramData")
            .map(PathBuf::from)
            .filter(|path| path.is_absolute())
            .unwrap_or_else(|| PathBuf::from(r"C:\ProgramData"))
    } else {
        PathBuf::from("/etc")
    };
    base.join("miyanosuzu").join("config.toml")
}

fn load_from(
    explicit: Option<PathBuf>,
    system: PathBuf,
    executable: impl FnOnce() -> io::Result<PathBuf>,
) -> Result<(PathBuf, String), String> {
    // 只有前两处都未命中才定位可执行文件，启动目录不参与自动查找。
    let portable =
        std::iter::once_with(|| executable().map(|exe| exe.with_file_name("config.toml")));
    let candidates = explicit.into_iter().chain([system]).map(Ok).chain(portable);
    let mut missing = Vec::new();
    for candidate in candidates {
        let path =
            candidate.map_err(|err| format!("Cannot locate the executable: {}", err.kind()))?;
        // 仅缺失时回退，避免掩盖更高优先级配置的权限或格式错误。
        match fs::read_to_string(&path) {
            Ok(source) => {
                return Ok((path, source));
            }
            Err(err) if err.kind() == io::ErrorKind::NotFound => {
                missing.push(path.display().to_string());
            }
            Err(err) => {
                return Err(format!(
                    "Cannot read configuration file {}: {}",
                    path.display(),
                    err.kind()
                ));
            }
        }
    }
    Err(format!(
        "Configuration file not found. Searched {}",
        missing.join(", ")
    ))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn system_config_uses_the_application_directory() {
        let path = system_path();
        assert!(path.is_absolute());
        assert!(path.ends_with("miyanosuzu/config.toml"));
        #[cfg(unix)]
        assert_eq!(path, PathBuf::from("/etc/miyanosuzu/config.toml"));
    }

    #[test]
    fn searches_in_order_and_stops_at_invalid_files() {
        let dir = env::temp_dir().join(format!("miyanosuzu-config-{}", std::process::id()));
        fs::create_dir(&dir).unwrap();
        let explicit = dir.join("explicit.toml");
        let system = dir.join("system.toml");
        let portable = dir.join("config.toml");
        let load = |path| {
            let (path, source) = load_from(path, system.clone(), || Ok(dir.join("miyanosuzu")))?;
            crate::config::parse_file(&path, &source, false)
        };
        let configured = || load(Some(explicit.clone()));

        let error = configured().err().unwrap();
        assert!(error.starts_with("Configuration file not found."));
        for name in ["explicit.toml", "system.toml", "config.toml"] {
            assert!(error.contains(name));
        }
        let write = |path, seconds| {
            fs::write(
                path,
                format!("config_version = 1\nsample_interval_secs = {seconds}"),
            )
            .unwrap();
        };
        write(&portable, 3);
        assert_eq!(load(None).unwrap().interval.get(), 3);
        assert_eq!(configured().unwrap().interval.get(), 3);
        write(&system, 2);
        assert_eq!(load(None).unwrap().interval.get(), 2);
        assert_eq!(configured().unwrap().interval.get(), 2);
        write(&explicit, 1);
        assert_eq!(configured().unwrap().interval.get(), 1);

        write(&explicit, 0);
        let invalid = configured().err().unwrap();
        assert!(
            invalid.contains(
                "explicit.toml: sample_interval_secs must be a positive integer in seconds"
            )
        );
        fs::write(&system, [0xff]).unwrap();
        let unreadable = load(None).err().unwrap();
        assert!(unreadable.starts_with("Cannot read configuration file "));
        assert!(unreadable.contains("system.toml"));
        fs::remove_dir_all(dir).unwrap();
    }
}
