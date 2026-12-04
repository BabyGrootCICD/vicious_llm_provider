//! Bearer-token auth (port of `src/auth.js`). `GATEWAY_TOKEN_SHA256` holds a comma-separated
//! list of hex SHA-256 digests, so plaintext tokens are never stored server-side.

use crate::json::is_hex;
use sha2::{Digest, Sha256};

pub fn sha256_hex(s: &str) -> String {
    Sha256::digest(s.as_bytes())
        .iter()
        .map(|b| format!("{b:02x}"))
        .collect()
}

pub fn parse_token_hashes(raw: &str) -> Vec<String> {
    raw.split(',')
        .map(|s| s.trim().to_lowercase())
        .filter(|s| is_hex(s, 64))
        .collect()
}

fn constant_time_eq(a: &[u8], b: &[u8]) -> bool {
    if a.len() != b.len() {
        return false;
    }
    a.iter().zip(b).fold(0u8, |d, (x, y)| d | (x ^ y)) == 0
}

/// `Authorization` header -> caller id (first 12 hex chars of the token hash, safe to log).
/// The header must be `Bearer <16-512 non-space chars>`. Every hash is compared (no early exit).
pub fn authenticate(header: Option<&str>, hashes: &[String]) -> Option<String> {
    if hashes.is_empty() {
        return None;
    }
    let rest = header?.strip_prefix("Bearer")?;
    let token = rest.trim_start_matches(char::is_whitespace);
    if token.len() == rest.len() {
        return None; // no whitespace after "Bearer"
    }
    let n = token.chars().count();
    if !(16..=512).contains(&n) || token.chars().any(char::is_whitespace) {
        return None;
    }
    let digest = sha256_hex(token);
    let mut matched = false;
    for h in hashes {
        matched |= constant_time_eq(digest.as_bytes(), h.as_bytes());
    }
    matched.then(|| digest[..12].to_owned())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::testkit::TOKEN;

    #[test]
    fn hashing_and_parsing() {
        assert_eq!(
            sha256_hex("abc"),
            "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"
        );
        let h = sha256_hex(TOKEN);
        assert_eq!(
            parse_token_hashes(&format!(" {}, nothex ,", h.to_uppercase())),
            vec![h]
        );
        assert!(parse_token_hashes("").is_empty());
    }

    #[test]
    fn authenticate_bearer() {
        let hashes = vec![sha256_hex("x".repeat(20).as_str()), sha256_hex(TOKEN)];
        let id = authenticate(Some(&format!("Bearer {TOKEN}")), &hashes).unwrap();
        assert_eq!(id, sha256_hex(TOKEN)[..12]);
        assert!(authenticate(Some(&format!("Bearer  \t{TOKEN}")), &hashes).is_some());
        for bad in [
            None,
            Some(""),
            Some("Bearer short"),
            Some(&*format!("Basic {TOKEN}")),
            Some(&*format!("Bearer{TOKEN}")),
            Some(&*format!("Bearer {TOKEN} x")),
            Some("Bearer wrong-token-0123456789abcdef"),
        ] {
            assert_eq!(authenticate(bad, &hashes), None, "{bad:?}");
        }
        assert_eq!(authenticate(Some(&format!("Bearer {TOKEN}")), &[]), None);
    }
}
