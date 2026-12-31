//! What a hook printed, masked before it reaches a terminal or a CI log.
//!
//! The TypeScript redactor is far too large to port, so this one is blunter
//! and masks more. Every scan is linear: a hook chooses the input.

const MASK: &str = "***REDACTED***";

/// Words that mark the name of a secret, wherever they sit in an identifier.
const LABELS: &[&str] = &[
    "token",
    "secret",
    "password",
    "passwd",
    "apikey",
    "api_key",
    "api-key",
    "accesskey",
    "access_key",
    "access-key",
    "privatekey",
    "private_key",
    "private-key",
    "credential",
    "authorization",
];

pub fn redact(text: &str) -> String {
    let mut out = mask_labelled(text);
    out = mask_userinfo(&out);
    // Google tokens carry dots and doubled slashes that split a long run.
    for prefix in ["ya29.", "1//0"] {
        out = mask_prefixed(&out, prefix);
    }
    mask_long_runs(&out)
}

fn is_identifier(byte: u8) -> bool {
    byte.is_ascii_alphanumeric() || byte == b'_' || byte == b'-'
}

/// Quotes, markup and space that may sit between a name and its `:` or `=`.
fn is_padding(byte: u8) -> bool {
    byte.is_ascii_whitespace() || b"\"'`*~<>)]}\\".contains(&byte)
}

/// The first position at or after `from` whose byte fails `test`.
fn skip(bytes: &[u8], from: usize, test: impl Fn(u8) -> bool) -> usize {
    bytes[from..]
        .iter()
        .position(|&byte| !test(byte))
        .map_or(bytes.len(), |found| from + found)
}

/// Where the value introduced by the identifier at `start..end` begins.
fn value_start(bytes: &[u8], start: usize, end: usize) -> Option<usize> {
    let name = bytes[start..end].to_ascii_lowercase();
    let after_space = skip(bytes, end, |byte| byte.is_ascii_whitespace());
    let value = if (name.ends_with(b"bearer") || name.ends_with(b"basic")) && after_space > end {
        after_space
    } else if LABELS.iter().any(|label| contains(&name, label.as_bytes())) {
        let separator = skip(bytes, end, is_padding);
        if matches!(bytes.get(separator), Some(b':' | b'=')) {
            skip(bytes, separator + 1, |byte| byte.is_ascii_whitespace())
        } else if name.starts_with(b"-") {
            after_space
        } else {
            return None;
        }
    } else {
        return None;
    };
    (value < bytes.len()).then_some(value)
}

/// Linear in `name`: every label is short and fixed.
fn contains(name: &[u8], label: &[u8]) -> bool {
    name.windows(label.len()).any(|window| window == label)
}

/// Mask from the first labelled value to the end of the text, because a value
/// may wrap or be quoted over several lines.
fn mask_labelled(text: &str) -> String {
    let bytes = text.as_bytes();
    let mut cut = text.find("-----BEGIN");
    let mut at = 0;
    while at < bytes.len() && cut.is_none_or(|cut| at < cut) {
        if !is_identifier(bytes[at]) {
            at += 1;
            continue;
        }
        let end = skip(bytes, at, is_identifier);
        if let Some(value) = value_start(bytes, at, end) {
            cut = Some(cut.map_or(value, |cut| cut.min(value)));
            break;
        }
        at = end;
    }
    // A cut follows ASCII or starts a match, so it is a char boundary.
    match cut {
        Some(cut) => format!("{}{MASK}", &text[..cut]),
        None => text.to_string(),
    }
}

/// `user:password@host`, in a URL or on its own.
fn mask_userinfo(text: &str) -> String {
    text.split_inclusive(char::is_whitespace)
        .map(|word| match word.rfind('@') {
            Some(at) if word[..at].contains(':') => format!("{MASK}{}", &word[at..]),
            _ => word.to_string(),
        })
        .collect()
}

/// Mask `prefix` and everything up to the next space.
fn mask_prefixed(text: &str, prefix: &str) -> String {
    let mut out = String::with_capacity(text.len());
    let mut rest = text;
    while let Some(start) = rest.find(prefix) {
        out.push_str(&rest[..start]);
        out.push_str(MASK);
        let tail = &rest[start..];
        rest = &tail[tail.find(char::is_whitespace).unwrap_or(tail.len())..];
    }
    out.push_str(rest);
    out
}

/// Long runs with a digit or a capital look like keys; a lower-case path such
/// as `/opt/vibe-hooks/failure` does not.
fn mask_long_runs(text: &str) -> String {
    fn flush(out: &mut String, run: &str) {
        let keyish = run.len() >= 20
            && run
                .bytes()
                .any(|byte| byte.is_ascii_digit() || byte.is_ascii_uppercase());
        out.push_str(if keyish { MASK } else { run });
    }
    let mut out = String::with_capacity(text.len());
    let mut start = 0;
    for (at, c) in text.char_indices() {
        if !(c.is_ascii_alphanumeric() || "+/=_-".contains(c)) {
            flush(&mut out, &text[start..at]);
            out.push(c);
            start = at + c.len_utf8();
        }
    }
    flush(&mut out, &text[start..]);
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_labelled_value_is_masked_to_the_end() {
        for (input, expected) in [
            ("token: abc", "token: ***REDACTED***"),
            ("TOKEN=abc\nand more", "TOKEN=***REDACTED***"),
            (
                "{\"client_secret\": \"a b\"}",
                "{\"client_secret\": ***REDACTED***",
            ),
            ("password:\n  hunter2", "password:\n  ***REDACTED***"),
            ("**Passwd**: x", "**Passwd**: ***REDACTED***"),
            ("apiKey = x", "apiKey = ***REDACTED***"),
            ("x-api-key: x", "x-api-key: ***REDACTED***"),
            ("AWS_ACCESS_KEY_ID=x", "AWS_ACCESS_KEY_ID=***REDACTED***"),
            ("private_key=x", "private_key=***REDACTED***"),
            ("credentials: x", "credentials: ***REDACTED***"),
            ("Authorization: x", "Authorization: ***REDACTED***"),
            ("run --token abc def", "run --token ***REDACTED***"),
            ("sent Bearer abc", "sent Bearer ***REDACTED***"),
            ("Basic dXNlcg==", "Basic ***REDACTED***"),
            ("token: é", "token: ***REDACTED***"),
            (
                "key follows\n-----BEGIN RSA KEY-----\nabc",
                "key follows\n***REDACTED***",
            ),
        ] {
            assert_eq!(redact(input), expected, "{input}");
        }
    }

    #[test]
    fn unlabelled_credential_shapes_are_masked() {
        let github = format!("gh{}_{}", "p", "A1".repeat(18));
        let hex = "0a".repeat(16);
        let google = format!("ya{}.{}", 29, "a.b");
        let refresh = format!("1//{}{}", 0, "ab.cd");
        for secret in [&github, &hex, &google, &refresh] {
            assert_eq!(
                redact(&format!("got {secret} back")),
                "got ***REDACTED*** back",
                "{secret}"
            );
        }
        let url = format!("fetch https://user:{}@host.example/x", "pw");
        assert_eq!(redact(&url), "fetch ***REDACTED***@host.example/x");
    }

    #[test]
    fn ordinary_diagnostics_survive() {
        for text in [
            "token rejected by server",
            "/opt/secret/hook.sh: not found",
            "hook-token.sh: line 3: exit 1",
            "/opt/vibe-hooks/failure: permission denied",
            "mail ops@example.com at 12:30",
            "basic",
            "token:",
            "Timed out after 1000ms\nboom",
        ] {
            assert_eq!(redact(text), text);
        }
    }

    #[test]
    fn hostile_long_input_is_handled_by_every_scan() {
        let many = 200_000;
        for (input, expected) in [
            ("token".repeat(many / 5), "token".repeat(many / 5)),
            ("token ".repeat(many / 6), "token ".repeat(many / 6)),
            (
                format!("token{}x", " ".repeat(many)),
                format!("token{}x", " ".repeat(many)),
            ),
            (
                format!("{}@", ":".repeat(many)),
                "***REDACTED***@".to_string(),
            ),
            ("@".repeat(many), "@".repeat(many)),
            (": @ ".repeat(many / 4), ": @ ".repeat(many / 4)),
            ("ya29.".repeat(many / 5), MASK.to_string()),
            (
                "ya29. ".repeat(many / 6),
                format!("{MASK} ").repeat(many / 6),
            ),
            ("1//0".repeat(many / 4), MASK.to_string()),
            ("A".repeat(many), MASK.to_string()),
        ] {
            assert!(redact(&input) == expected, "{}", &input[..20]);
        }
    }
}
