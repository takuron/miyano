/// Checks a decoded field against the plain text length and character limits.
// // 检查解码后的字段是否符合纯文本长度和字符限制。
pub(crate) fn valid_text(value: &str) -> bool {
    !value.trim().is_empty()
        && value.len() <= 2048
        && value.chars().count() <= 512
        && !value.chars().any(|ch| {
            ch.is_control()
                || matches!(
                    ch, '<' | '>' | '\u{061c}' | '\u{200e}'..='\u{200f}' | '\u{2028}'..='\u{202e}'
                        | '\u{2066}'..='\u{2069}' | '\u{feff}'
                )
        })
}

/// Formats a count only when it fits the exact integer range of Report v1.
// // 仅将符合 Report v1 精确整数范围的计数转换为字符串。
pub(crate) fn count(value: u64) -> Option<String> {
    (value <= 9_007_199_254_740_991).then(|| value.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn field_value_boundaries() {
        assert!(valid_text(&"山".repeat(512)));
        assert!(!valid_text(&"山".repeat(513)));
        assert_eq!(count(0).as_deref(), Some("0"));
        assert!(count(9_007_199_254_740_992).is_none());
    }
}
