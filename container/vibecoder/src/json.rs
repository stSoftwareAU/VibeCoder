//! The JSON this binary needs, with no dependencies: what `JSON.parse` accepts
//! and what `JSON.stringify` writes, so the hook contract reads the same as the
//! TypeScript one byte for byte.
//!
//! Two inputs differ from `JSON.parse`: a lone surrogate becomes U+FFFD, and
//! nesting past [`MAX_DEPTH`] is refused rather than overflowing the stack.

use std::fmt::Write as _;

const MAX_DEPTH: u32 = 128;

#[derive(Clone, Debug, PartialEq)]
pub enum Value {
    Null,
    Bool(bool),
    Number(f64),
    String(String),
    Array(Vec<Value>),
    Object(Vec<(String, Value)>),
}

impl From<&str> for Value {
    fn from(text: &str) -> Self {
        Value::String(text.to_string())
    }
}

/// An object with its keys in the order given.
/// A step's `--request` as the subcommands take it: inline JSON, or `-` to
/// read at most `max_bytes` from stdin, where a request is neither cut by an
/// argument's size limit nor readable by other local users. It must be an
/// object.
pub fn request(source: &str, max_bytes: u64) -> Result<Value, String> {
    let read;
    let text = if source == "-" {
        let mut text = String::new();
        std::io::Read::read_to_string(
            &mut std::io::Read::take(std::io::stdin(), max_bytes + 1),
            &mut text,
        )
        .map_err(|error| format!("the request could not be read from stdin: {error}"))?;
        if text.len() as u64 > max_bytes {
            return Err(format!("the request is larger than {max_bytes} bytes"));
        }
        read = text;
        read.as_str()
    } else {
        source
    };
    match parse_at(text) {
        Ok(request @ Value::Object(_)) => Ok(request),
        Ok(_) => Err("the request must be a JSON object".to_string()),
        Err((line, column)) => Err(format!(
            "the request is not valid JSON (it stops at line {line}, column {column})"
        )),
    }
}

pub fn object<const N: usize>(entries: [(&str, Value); N]) -> Value {
    object_of(entries)
}

/// [`object`], for entries whose number is known only at run time.
pub fn object_of<'a>(entries: impl IntoIterator<Item = (&'a str, Value)>) -> Value {
    Value::Object(
        entries
            .into_iter()
            .map(|(key, value)| (key.to_string(), value))
            .collect(),
    )
}

impl Value {
    /// An object's value for `key`; the last one wins, as in `JSON.parse`.
    pub fn get(&self, key: &str) -> Option<&Value> {
        match self {
            Value::Object(entries) => entries
                .iter()
                .rev()
                .find(|(name, _)| name == key)
                .map(|(_, value)| value),
            _ => None,
        }
    }

    /// `JSON.stringify(value)`.
    pub fn compact(&self) -> String {
        let mut out = String::new();
        self.write(&mut out, None);
        out
    }

    /// `JSON.stringify(value, null, 2)`.
    pub fn pretty(&self) -> String {
        let mut out = String::new();
        self.write(&mut out, Some(0));
        out
    }

    fn write(&self, out: &mut String, indent: Option<usize>) {
        match self {
            Value::Null => out.push_str("null"),
            Value::Bool(flag) => out.push_str(if *flag { "true" } else { "false" }),
            Value::Number(number) if number.is_finite() => out.push_str(&js_number(*number)),
            Value::Number(_) => out.push_str("null"),
            Value::String(text) => write_string(out, text),
            Value::Array(items) => {
                write_list(out, indent, ['[', ']'], items, |out, item, inner| {
                    item.write(out, inner);
                })
            }
            Value::Object(entries) => write_list(
                out,
                indent,
                ['{', '}'],
                entries,
                |out, (key, value), inner| {
                    write_string(out, key);
                    out.push_str(if inner.is_some() { ": " } else { ":" });
                    value.write(out, inner);
                },
            ),
        }
    }
}

fn write_list<T>(
    out: &mut String,
    indent: Option<usize>,
    [open, close]: [char; 2],
    items: &[T],
    write_item: impl Fn(&mut String, &T, Option<usize>),
) {
    let inner = indent.map(|depth| depth + 1);
    let new_line = |out: &mut String, depth: Option<usize>| {
        if let Some(depth) = depth {
            out.push('\n');
            out.push_str(&"  ".repeat(depth));
        }
    };
    out.push(open);
    for (index, item) in items.iter().enumerate() {
        if index > 0 {
            out.push(',');
        }
        new_line(out, inner);
        write_item(out, item, inner);
    }
    if !items.is_empty() {
        new_line(out, indent);
    }
    out.push(close);
}

fn write_string(out: &mut String, text: &str) {
    out.push('"');
    for c in text.chars() {
        match c {
            '"' => out.push_str("\\\""),
            '\\' => out.push_str("\\\\"),
            '\u{8}' => out.push_str("\\b"),
            '\u{c}' => out.push_str("\\f"),
            '\n' => out.push_str("\\n"),
            '\r' => out.push_str("\\r"),
            '\t' => out.push_str("\\t"),
            c if c < ' ' => {
                // Writing to a String cannot fail.
                let _ = write!(out, "\\u{:04x}", u32::from(c));
            }
            c => out.push(c),
        }
    }
    out.push('"');
}

/// JavaScript's `String(number)`: refusals quote the number the operator typed
/// the way the TypeScript command does.
pub fn js_number(number: f64) -> String {
    if number.is_nan() {
        return "NaN".to_string();
    }
    if number == 0.0 {
        return "0".to_string();
    }
    if number < 0.0 {
        return format!("-{}", js_number(-number));
    }
    if number.is_infinite() {
        return "Infinity".to_string();
    }
    // Rust's shortest round-trip digits, laid out by ECMAScript's rules.
    let scientific = format!("{number:e}");
    let (mantissa, exponent) = scientific.split_once('e').unwrap_or((&scientific, "0"));
    let digits = mantissa.replace('.', "");
    let count = digits.len() as i32;
    let point = exponent.parse::<i32>().unwrap_or(0) + 1;
    if (count..=21).contains(&point) {
        format!("{digits}{}", "0".repeat((point - count) as usize))
    } else if (1..=21).contains(&point) {
        let (whole, fraction) = digits.split_at(point as usize);
        format!("{whole}.{fraction}")
    } else if (-5..=0).contains(&point) {
        format!("0.{}{digits}", "0".repeat(-point as usize))
    } else {
        format!("{mantissa}e{:+}", point - 1)
    }
}

/// `JSON.parse`, or `None` where it would throw.
pub fn parse(text: &str) -> Option<Value> {
    parse_at(text).ok()
}

/// [`parse`], naming the 1-based line and column (in characters) where the
/// reader stopped when the text is refused, so a message can point there.
pub fn parse_at(text: &str) -> Result<Value, (usize, usize)> {
    let mut parser = Parser { text, at: 0 };
    let parsed = parser.value(0).and_then(|value| {
        parser.skip_whitespace();
        (parser.at == text.len()).then_some(value)
    });
    parsed.ok_or_else(|| {
        let before = &text[..parser.at];
        let line = before.matches('\n').count() + 1;
        let column = before.rsplit('\n').next().unwrap_or("").chars().count() + 1;
        (line, column)
    })
}

/// `at` only ever stops on a character boundary: it moves over ASCII syntax or
/// over whole string runs that end at an ASCII byte.
struct Parser<'a> {
    text: &'a str,
    at: usize,
}

impl Parser<'_> {
    fn peek(&self) -> Option<u8> {
        self.text.as_bytes().get(self.at).copied()
    }

    fn eat(&mut self, byte: u8) -> bool {
        let found = self.peek() == Some(byte);
        if found {
            self.at += 1;
        }
        found
    }

    fn skip_whitespace(&mut self) {
        while matches!(self.peek(), Some(b' ' | b'\t' | b'\n' | b'\r')) {
            self.at += 1;
        }
    }

    fn value(&mut self, depth: u32) -> Option<Value> {
        if depth > MAX_DEPTH {
            return None;
        }
        self.skip_whitespace();
        match self.peek()? {
            b'"' => self.string().map(Value::String),
            b'[' => self.array(depth),
            b'{' => self.object(depth),
            b'n' => self.word("null", Value::Null),
            b't' => self.word("true", Value::Bool(true)),
            b'f' => self.word("false", Value::Bool(false)),
            _ => self.number(),
        }
    }

    fn word(&mut self, word: &str, value: Value) -> Option<Value> {
        let found = self.text.as_bytes()[self.at..].starts_with(word.as_bytes());
        found.then(|| {
            self.at += word.len();
            value
        })
    }

    fn digits(&mut self) -> Option<()> {
        let start = self.at;
        while self.peek().is_some_and(|byte| byte.is_ascii_digit()) {
            self.at += 1;
        }
        (self.at > start).then_some(())
    }

    fn number(&mut self) -> Option<Value> {
        let start = self.at;
        self.eat(b'-');
        // A leading zero stands alone.
        if !self.eat(b'0') {
            self.digits()?;
        }
        if self.eat(b'.') {
            self.digits()?;
        }
        if self.eat(b'e') || self.eat(b'E') {
            if !self.eat(b'+') {
                self.eat(b'-');
            }
            self.digits()?;
        }
        self.text[start..self.at].parse().ok().map(Value::Number)
    }

    fn string(&mut self) -> Option<String> {
        if !self.eat(b'"') {
            return None;
        }
        let mut out = String::new();
        loop {
            let start = self.at;
            while self
                .peek()
                .is_some_and(|byte| byte >= b' ' && byte != b'"' && byte != b'\\')
            {
                self.at += 1;
            }
            out.push_str(&self.text[start..self.at]);
            if self.eat(b'"') {
                return Some(out);
            }
            // Anything else here is a control character or the end.
            if !self.eat(b'\\') {
                return None;
            }
            let escape = self.peek()?;
            self.at += 1;
            out.push(match escape {
                b'"' => '"',
                b'\\' => '\\',
                b'/' => '/',
                b'b' => '\u{8}',
                b'f' => '\u{c}',
                b'n' => '\n',
                b'r' => '\r',
                b't' => '\t',
                b'u' => self.unicode_escape()?,
                _ => return None,
            });
        }
    }

    fn unicode_escape(&mut self) -> Option<char> {
        let first = self.hex4()?;
        if (0xD800..0xDC00).contains(&first) && self.text[self.at..].starts_with("\\u") {
            let back = self.at;
            self.at += 2;
            let second = self.hex4()?;
            if (0xDC00..0xE000).contains(&second) {
                return char::from_u32(0x10000 + ((first - 0xD800) << 10) + (second - 0xDC00));
            }
            self.at = back;
        }
        Some(char::from_u32(first).unwrap_or(char::REPLACEMENT_CHARACTER))
    }

    fn hex4(&mut self) -> Option<u32> {
        let hex = self.text.as_bytes().get(self.at..self.at + 4)?;
        let mut code = 0;
        for byte in hex {
            code = code * 16 + char::from(*byte).to_digit(16)?;
        }
        self.at += 4;
        Some(code)
    }

    fn array(&mut self, depth: u32) -> Option<Value> {
        self.at += 1;
        let mut items = Vec::new();
        self.skip_whitespace();
        if self.eat(b']') {
            return Some(Value::Array(items));
        }
        loop {
            items.push(self.value(depth + 1)?);
            self.skip_whitespace();
            if self.eat(b']') {
                return Some(Value::Array(items));
            }
            if !self.eat(b',') {
                return None;
            }
        }
    }

    fn object(&mut self, depth: u32) -> Option<Value> {
        self.at += 1;
        let mut entries = Vec::new();
        self.skip_whitespace();
        if self.eat(b'}') {
            return Some(Value::Object(entries));
        }
        loop {
            self.skip_whitespace();
            let key = self.string()?;
            self.skip_whitespace();
            if !self.eat(b':') {
                return None;
            }
            entries.push((key, self.value(depth + 1)?));
            self.skip_whitespace();
            if self.eat(b'}') {
                return Some(Value::Object(entries));
            }
            if !self.eat(b',') {
                return None;
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn documents_render_as_json_stringify_would() {
        let value =
            parse(r#" {"a":[1,true,null,{}],"b":"x\u0041\ud83d\ude00\/","c":[],"d":{"e":-1.5}} "#)
                .unwrap();
        assert_eq!(
            value.compact(),
            "{\"a\":[1,true,null,{}],\"b\":\"xA\u{1F600}/\",\"c\":[],\"d\":{\"e\":-1.5}}"
        );
        assert_eq!(
            value.pretty(),
            "{\n  \"a\": [\n    1,\n    true,\n    null,\n    {}\n  ],\n  \"b\": \
             \"xA\u{1F600}/\",\n  \"c\": [],\n  \"d\": {\n    \"e\": -1.5\n  }\n}"
        );
        assert_eq!(
            Value::from("\u{8}\u{c}\n\r\t\"\\\u{1}\u{1f}\u{7f}").compact(),
            "\"\\b\\f\\n\\r\\t\\\"\\\\\\u0001\\u001f\u{7f}\""
        );
        assert_eq!(parse(r#""\ud800x""#), Some(Value::from("\u{FFFD}x")));
        let repeated = parse(r#"{"k":1,"k":2}"#).unwrap();
        assert_eq!(repeated.get("k"), Some(&Value::Number(2.0)));
    }

    #[test]
    fn numbers_print_as_javascript_prints_them() {
        for (text, printed) in [
            ("0", "0"),
            ("-0", "0"),
            ("42", "42"),
            ("1.5", "1.5"),
            ("-12.25", "-12.25"),
            ("1e3", "1000"),
            ("1e21", "1e+21"),
            ("123e19", "1.23e+21"),
            ("0.000001", "0.000001"),
            ("1.5E-7", "1.5e-7"),
            ("1e400", "Infinity"),
        ] {
            let Some(Value::Number(number)) = parse(text) else {
                panic!("{text} is a number");
            };
            assert_eq!(js_number(number), printed, "{text}");
        }
        assert_eq!(Value::Number(f64::INFINITY).compact(), "null");
    }

    #[test]
    fn a_refusal_names_where_the_reader_stopped() {
        assert_eq!(parse_at("{not json"), Err((1, 2)));
        assert_eq!(parse_at("{\n  \"a\": 1,\n  \"é\": tru\n}"), Err((3, 8)));
        assert_eq!(parse_at("[1] 2"), Err((1, 5)));
        assert_eq!(parse_at(""), Err((1, 1)));
        assert_eq!(parse_at("[1]"), Ok(Value::Array(vec![Value::Number(1.0)])));
    }

    #[test]
    fn what_json_parse_refuses_is_refused() {
        for text in [
            "",
            "01",
            "1.",
            ".5",
            "+1",
            "-",
            "1e",
            "[1,]",
            "{\"a\":1,}",
            "{a:1}",
            "\"a",
            "nul",
            "{} x",
            "'a'",
            "\"\u{1}\"",
            "\"\\x\"",
            "\"\\u12\"",
            "NaN",
            "Infinity",
            "\u{a0}1",
            "/opt/hook.sh",
        ] {
            assert_eq!(parse(text), None, "{text:?}");
        }
        assert_eq!(parse(&"[".repeat(100_000)), None);
    }
}
