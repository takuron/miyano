use std::ffi::OsString;
use std::path::PathBuf;

/// Parses the optional configuration path from arguments after the program name.
///
/// # Errors
/// Returns usage information for an empty path or unexpected arguments.
// // 从程序名之后的参数中读取可选配置路径。
// //
// // # 错误
// // 路径为空或参数不合规时返回用法。
pub(super) fn config_path(
    mut args: impl Iterator<Item = OsString>,
) -> Result<Option<PathBuf>, String> {
    match (args.next(), args.next(), args.next()) {
        (None, None, None) => Ok(None),
        (Some(flag), Some(path), None) if flag == "--config" && !path.is_empty() => {
            Ok(Some(path.into()))
        }
        _ => Err("用法：miyanosuzu [--config <路径>]".into()),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn accepts_one_optional_path_only() {
        let parse = |args: &[&str]| config_path(args.iter().map(OsString::from));
        assert_eq!(parse(&[]).unwrap(), None);
        assert_eq!(
            parse(&["--config", "local.toml"]).unwrap(),
            Some("local.toml".into())
        );
        for args in [
            &["--config"][..],
            &["--config", ""],
            &["--other", "x"],
            &["--config", "x", "y"],
        ] {
            assert!(parse(args).is_err());
        }
    }
}
