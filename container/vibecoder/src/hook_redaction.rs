//! What a hook printed and what the operator passed, masked before printing.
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
    // Read before masking, which can remove the key id. An AWS secret key may
    // start with `/`, so beside an id nothing passes as a path.
    let aws = text.contains("AKIA") || text.contains("ASIA");
    let mut out = mask_labelled(text);
    out = mask_userinfo(&out);
    // Google tokens carry dots and doubled slashes that split a long run.
    for prefix in ["ya29.", "1//0"] {
        out = mask_prefixed(&out, prefix);
    }
    mask_long_runs(&out, !aws)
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

/// Mask each labelled value to the end of its line. A quoted value may run over
/// lines, as may a PEM block, so either masks to the end of the text.
fn mask_labelled(text: &str) -> String {
    let bytes = text.as_bytes();
    let pem = text.find("-----BEGIN");
    let mut out = String::with_capacity(text.len());
    // Everything before this is already in `out`, masked or not.
    let mut copied = 0;
    let mut at = 0;
    // A cut follows ASCII or starts a match, so it is a char boundary.
    while at < pem.unwrap_or(bytes.len()) {
        if !is_identifier(bytes[at]) {
            at += 1;
            continue;
        }
        let end = skip(bytes, at, is_identifier);
        // Labels on a masked line are still read: their value may be on the next.
        if let Some(value) = value_start(bytes, at, end).filter(|&value| value >= copied) {
            let line_end = skip(bytes, value, |byte| byte != b'\n');
            let quoted = bytes[value..line_end]
                .iter()
                .any(|byte| b"\"'`".contains(byte));
            out.push_str(&text[copied..pem.map_or(value, |pem| pem.min(value))]);
            out.push_str(MASK);
            if quoted || pem.is_some_and(|pem| pem < line_end) {
                return out;
            }
            copied = line_end;
        }
        at = end;
    }
    match pem {
        Some(pem) => {
            out.push_str(&text[copied..pem]);
            out.push_str(MASK);
        }
        None => out.push_str(&text[copied..]),
    }
    out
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
/// as `/opt/vibe-hooks/failure` does not. `=` ends a run, so `FILE=/opt/x` is
/// judged as a path. When `paths` is set, each segment of an absolute path is
/// judged on its own, and masked only if one of its `-` or `_` separated pieces
/// looks like a key, or it is 20+ characters shaped like a known key (Google,
/// GitHub, `sk-`). An environment variable name is never masked.
fn mask_long_runs(text: &str, paths: bool) -> String {
    fn keyish(part: &str) -> bool {
        part.len() >= 20
            && part
                .bytes()
                .any(|byte| byte.is_ascii_digit() || byte.is_ascii_uppercase())
    }
    fn is_name(part: &str) -> bool {
        part.contains('_') && part.bytes().all(|b| b.is_ascii_uppercase() || b == b'_')
    }
    // Key bodies hold `-` and `_`, so their pieces may all be short. A bare
    // `sk-` is not enough: `task-` and `desk-` are ordinary.
    fn known_key(segment: &str) -> bool {
        segment.len() >= 20
            && (segment.contains("AIza")
                || segment.contains("github_pat_")
                || segment.starts_with("sk-")
                || segment.contains("-sk-"))
    }
    let flush = |out: &mut String, run: &str| {
        if paths && run.starts_with('/') {
            for (index, segment) in run.split('/').enumerate() {
                if index > 0 {
                    out.push('/');
                }
                let secret = !is_name(segment)
                    && (known_key(segment) || segment.split(['-', '_']).any(keyish));
                out.push_str(if secret { MASK } else { segment });
            }
        } else {
            let secret = !is_name(run) && keyish(run);
            out.push_str(if secret { MASK } else { run });
        }
    };
    let mut out = String::with_capacity(text.len());
    let mut start = 0;
    for (at, c) in text.char_indices() {
        if !(c.is_ascii_alphanumeric() || "+/_-".contains(c)) {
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
    fn a_labelled_value_is_masked_to_the_end_of_its_line() {
        for (input, expected) in [
            ("token: abc", "token: ***REDACTED***"),
            ("TOKEN=abc\nand more", "TOKEN=***REDACTED***\nand more"),
            ("PASSWORD: \"two\nwords\" x", "PASSWORD: ***REDACTED***"),
            ("token='two\nwords'", "token=***REDACTED***"),
            ("token=`two\nwords`", "token=***REDACTED***"),
            (
                "token=a\nok\nsecret=b\nok",
                "token=***REDACTED***\nok\nsecret=***REDACTED***\nok",
            ),
            (
                "token=a password:\nhunter2",
                "token=***REDACTED***\n***REDACTED***",
            ),
            ("token=a -----BEGIN KEY-----\nabc", "token=***REDACTED***"),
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
        // The failure message names the case, not the fixture, so a failing
        // run does not print a credential-shaped value.
        for (case, secret) in [&github, &hex, &google, &refresh].iter().enumerate() {
            assert_eq!(
                redact(&format!("got {secret} back")),
                "got ***REDACTED*** back",
                "case {case}"
            );
        }
        let url = format!("fetch https://user:{}@host.example/x", "pw");
        assert_eq!(redact(&url), "fetch ***REDACTED***@host.example/x");
    }

    #[test]
    fn a_path_shaped_run_is_masked_only_beside_an_aws_key_id() {
        let key = ["/Ab3dE5gH7", "jK9mN1pQ3sT5", "vW7yZ9Ab3dE5gH7j"].join("/");
        assert_eq!(key.len(), 40);
        assert_eq!(redact(&key), key);
        let id = format!("AK{}{}", "IA", "QZ7XW3ER".repeat(2));
        assert_eq!(
            redact(&format!("AWS_ACCESS_KEY_ID={id}\ngot {key}")),
            "AWS_ACCESS_KEY_ID=***REDACTED***\ngot ***REDACTED***"
        );
        assert_eq!(redact(&format!("got {}", &key[1..])), "got ***REDACTED***");
    }

    #[test]
    fn ordinary_diagnostics_survive() {
        for text in [
            "token rejected by server",
            "/opt/secret/hook.sh: not found",
            "hook-token.sh: line 3: exit 1",
            "/opt/vibe-hooks/failure: permission denied",
            "/opt/MyApp/bin/report-tool2: line 3",
            "FILE=/opt/MyApp/bin/report-tool2",
            "mail ops@example.com at 12:30",
            "basic",
            "token:",
            "Timed out after 1000ms\nboom",
        ] {
            assert_eq!(redact(text), text);
        }
    }

    #[test]
    fn an_environment_variable_name_is_never_masked() {
        for text in [
            "VIBECODER_CALLBACK_CONTEXT: unbound variable",
            "/opt/x/VIBECODER_CALLBACK_CONTEXT",
        ] {
            assert_eq!(redact(text), text);
        }
        // Without an underscore, or with a digit, it is not a name.
        for run in ["QZXWERTY".repeat(3), "QZ7_XWER".repeat(3)] {
            assert_eq!(redact(&run), MASK, "{run}");
        }
    }

    #[test]
    fn a_long_segment_of_an_absolute_path_is_masked_on_its_own() {
        let token = format!("gh{}_{}", "p", "A1".repeat(18));
        assert_eq!(
            redact(&format!("spawn '/nope/{token}': gone")),
            "spawn '/nope/***REDACTED***': gone"
        );
        assert_eq!(
            redact(&format!("/opt/{token}/hook.sh")),
            "/opt/***REDACTED***/hook.sh"
        );
    }

    #[test]
    fn a_path_segment_is_judged_by_its_pieces() {
        for text in [
            "/tmp/vibe-conformance-test-87cd00a60f288fe1/s.sh",
            "/opt/Company-Hooks-v2-production/hook.sh",
        ] {
            assert_eq!(redact(text), text);
        }
        let token = format!("gh{}_{}", "p", "A1".repeat(18));
        assert_eq!(
            redact(&format!("/nope/{token}/x")),
            "/nope/***REDACTED***/x"
        );
        let slack = ["xoxb", &"1234".repeat(3), &"aB3dE5".repeat(4)].join("-");
        assert_eq!(
            redact(&format!("/services/{slack}")),
            "/services/***REDACTED***"
        );
    }

    #[test]
    fn a_known_key_split_into_short_pieces_is_masked_in_a_path() {
        // No `-` or `_` piece of this body reaches 20 characters.
        let body = ["Ab3dE5gH7jK", "mN1pQ3sT5vW7", "yZ9Ab3dE"].join("-");
        for key in [
            format!("AI{}{}", "zaSy", body.replacen('-', "_", 1)),
            format!("sk{}{body}", "-ant-api03-"),
            format!("sk{}{body}", "-proj-"),
            format!("github{}{}", "_pat_", body.replace('-', "_")),
            format!("key-sk{}{body}", "-"),
        ] {
            assert_eq!(redact(&format!("/nope/{key}")), "/nope/***REDACTED***");
            assert_eq!(redact(&format!("/nope/{key}/x")), "/nope/***REDACTED***/x");
        }
        let ordinary = "/opt/task-Runner-hooks-v2-production/run.sh";
        assert_eq!(redact(ordinary), ordinary);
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
            (
                "token: x\n".repeat(many / 9),
                format!("token: {MASK}\n").repeat(many / 9),
            ),
            ("token: ".repeat(many / 7), format!("token: {MASK}")),
        ] {
            assert!(redact(&input) == expected, "{}", &input[..20]);
        }
    }
}
