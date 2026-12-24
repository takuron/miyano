mod cli;
mod network;
mod path;
mod settings;

pub(crate) use settings::{BoardSettings, Config};

/// Loads the sampling configuration from the selected TOML file.
///
/// # Errors
/// Returns a redacted error for invalid arguments, unreadable files or invalid settings.
// // 从选定的 TOML 文件读取采样配置。
// //
// // # 错误
// // 参数错误、文件不可读或配置无效时返回脱敏错误。
pub(crate) fn load() -> Result<Config, String> {
    let options = cli::parse(std::env::args_os().skip(1))?;
    let (path, source) = path::read(options.path)?;
    let mut config = parse_file(&path, &source)?;
    config.sample_debug = options.sample_debug;
    Ok(config)
}

fn parse_file(path: &std::path::Path, source: &str) -> Result<Config, String> {
    settings::parse(source)
        .map_err(|err| format!("Invalid configuration in {}: {err}", path.display()))
}
