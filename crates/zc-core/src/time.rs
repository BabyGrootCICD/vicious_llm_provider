//! Timestamp parsing without a clock or a date crate (keeps the WebAssembly module small).
//!
//! Accepted (all UTC unless an offset is given), matching what `Date.parse` accepts for
//! ISO-8601: `YYYY-MM-DD`, `YYYY-MM-DDTHH:MM[:SS[.fff]](Z|±HH:MM)`. A date-time WITHOUT a
//! zone is rejected: JavaScript would read it as local time, which is ambiguous for
//! evidence, so it fails closed here.

pub const SECOND: i64 = 1000;
pub const MINUTE: i64 = 60 * SECOND;
pub const HOUR: i64 = 60 * MINUTE;
pub const DAY: i64 = 24 * HOUR;

/// Days since 1970-01-01 for a proleptic Gregorian date (Howard Hinnant's algorithm).
pub fn days_from_civil(y: i64, m: i64, d: i64) -> i64 {
    let y = if m <= 2 { y - 1 } else { y };
    let era = y.div_euclid(400);
    let yoe = y - era * 400;
    let mp = (m + 9) % 12;
    let doy = (153 * mp + 2) / 5 + d - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    era * 146_097 + doe - 719_468
}

/// (year, month 1-12, day 1-31) for days since the epoch.
pub fn civil_from_days(z: i64) -> (i64, i64, i64) {
    let z = z + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z - era * 146_097;
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    (
        if m <= 2 {
            yoe + era * 400 + 1
        } else {
            yoe + era * 400
        },
        m,
        d,
    )
}

pub fn days_in_month(y: i64, m: i64) -> i64 {
    days_from_civil(
        if m == 12 { y + 1 } else { y },
        if m == 12 { 1 } else { m + 1 },
        1,
    ) - days_from_civil(y, m, 1)
}

fn digits(s: &[u8], from: usize, n: usize) -> Option<i64> {
    let part = s.get(from..from + n)?;
    part.iter()
        .all(u8::is_ascii_digit)
        .then(|| part.iter().fold(0, |a, b| a * 10 + i64::from(b - b'0')))
}

/// Parse to Unix milliseconds, or `None` (treated as "no valid timestamp" = deny).
pub fn parse_ms(s: &str) -> Option<i64> {
    let b = s.as_bytes();
    let y = digits(b, 0, 4)?;
    if b.get(4) != Some(&b'-') || b.get(7) != Some(&b'-') {
        return None;
    }
    let mo = digits(b, 5, 2)?;
    let d = digits(b, 8, 2)?;
    if !(1..=12).contains(&mo) || d < 1 || d > days_in_month(y, mo) {
        return None;
    }
    let date_ms = days_from_civil(y, mo, d) * DAY;
    if b.len() == 10 {
        return Some(date_ms);
    }
    if !matches!(b.get(10), Some(b'T') | Some(b't')) {
        return None;
    }
    let h = digits(b, 11, 2)?;
    if b.get(13) != Some(&b':') {
        return None;
    }
    let mi = digits(b, 14, 2)?;
    let mut i = 16;
    let mut sec = 0;
    let mut ms = 0;
    if b.get(i) == Some(&b':') {
        sec = digits(b, i + 1, 2)?;
        i += 3;
        if b.get(i) == Some(&b'.') {
            let start = i + 1;
            let mut j = start;
            while b.get(j).is_some_and(u8::is_ascii_digit) {
                j += 1;
            }
            if j == start {
                return None;
            }
            let frac = &b[start..j.min(start + 3)];
            ms = frac.iter().fold(0, |a, c| a * 10 + i64::from(c - b'0'))
                * 10_i64.pow(3 - frac.len() as u32);
            i = j;
        }
    }
    if h > 24 || mi > 59 || sec > 59 || (h == 24 && (mi | sec | ms) != 0) {
        return None;
    }
    let offset = match b.get(i) {
        Some(b'Z') | Some(b'z') if b.len() == i + 1 => 0,
        Some(c @ (b'+' | b'-')) if b.len() == i + 6 && b[i + 3] == b':' => {
            let oh = digits(b, i + 1, 2)?;
            let om = digits(b, i + 4, 2)?;
            if oh > 23 || om > 59 {
                return None;
            }
            let o = oh * HOUR + om * MINUTE;
            if *c == b'+' { o } else { -o }
        }
        _ => return None,
    };
    Some(date_ms + h * HOUR + mi * MINUTE + sec * SECOND + ms - offset)
}

/// `new Date(ms).toISOString()`.
pub fn to_iso(ms: i64) -> String {
    let (y, m, d) = civil_from_days(ms.div_euclid(DAY));
    let r = ms.rem_euclid(DAY);
    format!(
        "{y:04}-{m:02}-{d:02}T{:02}:{:02}:{:02}.{:03}Z",
        r / HOUR,
        r % HOUR / MINUTE,
        r % MINUTE / SECOND,
        r % SECOND
    )
}

/// `YYYY-MM` in UTC.
pub fn month_key(ms: i64) -> String {
    let (y, m, _) = civil_from_days(ms.div_euclid(DAY));
    format!("{y:04}-{m:02}")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_iso_forms() {
        assert_eq!(parse_ms("1970-01-01T00:00:00Z"), Some(0));
        assert_eq!(parse_ms("2026-11-28T12:00:00Z"), Some(1_795_867_200_000));
        assert_eq!(parse_ms("2026-11-28T12:00:00.5Z"), Some(1_795_867_200_500));
        assert_eq!(
            parse_ms("2026-11-28T12:00:00.123456Z"),
            Some(1_795_867_200_123)
        );
        assert_eq!(
            parse_ms("2026-11-28T20:00:00+08:00"),
            Some(1_795_867_200_000)
        );
        assert_eq!(parse_ms("2026-11-28T12:00Z"), Some(1_795_867_200_000));
        assert_eq!(parse_ms("2026-11-28"), Some(1_795_824_000_000));
    }

    #[test]
    fn rejects_ambiguous_or_invalid() {
        for s in [
            "",
            "REPLACE_ME",
            "2026-11-28T12:00:00",
            "2026-02-30",
            "2026-13-01",
            "2026-11-28T25:00:00Z",
            "2026-11-28 12:00:00Z",
            "2026-11-28T12:00:00Zjunk",
        ] {
            assert_eq!(parse_ms(s), None, "{s}");
        }
    }

    #[test]
    fn iso_round_trip_and_month() {
        for ms in [0, 1_795_867_200_123, 951_782_400_000 /* 2000-02-29 */] {
            assert_eq!(parse_ms(&to_iso(ms)), Some(ms));
        }
        assert_eq!(to_iso(1_795_867_200_000), "2026-11-28T12:00:00.000Z");
        assert_eq!(month_key(1_795_867_200_000), "2026-11");
        assert_eq!(days_in_month(2028, 2), 29);
        assert_eq!(days_in_month(2026, 12), 31);
    }
}
