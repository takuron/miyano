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

/// Formats finite nonnegative measurements without exponential notation.
// // 将有限的非负测量值格式化为普通十进制。
pub(crate) fn decimal(value: f64, digits: usize) -> Option<String> {
    if !(0.0..=9_007_199_254_740_991.0).contains(&value) || digits > 8 {
        return None;
    }
    let raw = format!("{:.*}", digits, value.max(0.0));
    Some(if raw.contains('.') {
        raw.trim_end_matches('0').trim_end_matches('.').to_owned()
    } else {
        raw
    })
}

/// Rounds a nonnegative fraction once, checking its exact range first.
// // 先检查非负分数的精确范围，仅在输出时四舍五入一次。
pub(crate) fn ratio(n: u128, d: u128, digits: u32) -> Option<String> {
    if d == 0 || digits > 8 {
        return None;
    }
    let whole = n / d;
    let rem = n % d;
    if whole > 9_007_199_254_740_991 || (whole == 9_007_199_254_740_991 && rem != 0) {
        return None;
    }
    let scale = 10u128.pow(digits);
    let scaled = rem.checked_mul(scale)?;
    let fraction = scaled / d + u128::from(scaled % d >= d.div_ceil(2));
    if fraction == 0 {
        return Some(whole.to_string());
    }
    if fraction == scale {
        return Some((whole + 1).to_string());
    }
    Some(
        format!("{whole}.{fraction:0width$}", width = digits as usize)
            .trim_end_matches('0')
            .to_owned(),
    )
}

/// Formats a share of a positive total with at most two decimal places.
// // 将正总量中的占比格式化为最多两位小数的百分比。
pub(crate) fn percent(part: u128, total: u128) -> Option<String> {
    if part > total {
        return None;
    }
    ratio(part.checked_mul(100)?, total, 2)
}

/// Formats a counter increment per elapsed second.
// // 按实际经过的秒数格式化计数增长速率。
pub(crate) fn rate(delta: u128, elapsed: std::time::Duration) -> Option<String> {
    ratio(delta.checked_mul(1_000_000_000)?, elapsed.as_nanos(), 2)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn numeric_boundaries_and_rounding() {
        assert_eq!(percent(1, 32).as_deref(), Some("3.13"));
        assert_eq!(ratio(99999, 100000, 3).as_deref(), Some("1"));
        assert_eq!(ratio(1, 3, 6).as_deref(), Some("0.333333"));
        assert_eq!(ratio(18014398509481983, 2, 2), None);
        assert_eq!(percent(101, 100), None);
        assert_eq!(rate(1, std::time::Duration::ZERO), None);
        assert_eq!(decimal(f64::NAN, 2), None);
        assert_eq!(decimal(0.00000001, 8).as_deref(), Some("0.00000001"));
    }

    #[test]
    fn field_value_boundaries() {
        assert!(valid_text(&"山".repeat(512)));
        assert!(!valid_text(&"山".repeat(513)));
        assert_eq!(count(0).as_deref(), Some("0"));
        assert!(count(9_007_199_254_740_992).is_none());
    }
}
