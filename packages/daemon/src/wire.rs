//! Bounded JSONL control frames. Only control data is decoded here. After a
//! relay hello the buffered reader itself transfers to the byte pump.
use std::collections::BTreeMap;
use std::fmt::{self, Write};
use std::io::{self, BufRead, Read};

pub const MAX_LINE: usize = 8 * 1024 * 1024;
pub const MAX_VALUES: usize = 65_536;
pub const VERSION: i64 = 11;

// Preserve decimal settings and process timestamps without converting
// integer protocol fields through floating point.
#[derive(Clone, PartialEq, Eq)]
pub enum Value {
    Null,
    Bool(bool),
    Number(i64),
    Decimal(String),
    String(String),
    Array(Vec<Value>),
    Object(BTreeMap<String, Value>),
}

macro_rules! object {
    ($($key:literal: $value:expr),* $(,)?) => {
        $crate::wire::Value::Object(std::collections::BTreeMap::from([
            $(($key.to_owned(), $crate::wire::Value::from($value))),*
        ]))
    };
}
pub(crate) use object;

impl From<String> for Value {
    fn from(v: String) -> Self {
        Self::String(v)
    }
}
impl From<&str> for Value {
    fn from(v: &str) -> Self {
        Self::String(v.to_owned())
    }
}
impl From<i64> for Value {
    fn from(v: i64) -> Self {
        Self::Number(v)
    }
}
impl From<bool> for Value {
    fn from(v: bool) -> Self {
        Self::Bool(v)
    }
}
impl From<Vec<Value>> for Value {
    fn from(v: Vec<Value>) -> Self {
        Self::Array(v)
    }
}

impl Value {
    pub fn fields(&self) -> Option<&BTreeMap<String, Self>> {
        if let Self::Object(map) = self {
            Some(map)
        } else {
            None
        }
    }
    pub fn get(&self, name: &str) -> Option<&Self> {
        self.fields()?.get(name)
    }
    pub fn text(&self) -> Option<&str> {
        if let Self::String(s) = self {
            Some(s)
        } else {
            None
        }
    }
    pub fn string(&self, name: &str) -> Option<&str> {
        self.get(name)?.text()
    }
    pub fn only(&self, names: &[&str]) -> bool {
        self.fields()
            .is_some_and(|map| map.keys().all(|k| names.contains(&k.as_str())))
    }
    pub fn set(&mut self, key: &str, value: impl Into<Self>) {
        let Self::Object(map) = self else {
            panic!("expected an outgoing object")
        };
        map.insert(key.to_owned(), value.into());
    }
}

fn quote(s: &str, f: &mut fmt::Formatter<'_>) -> fmt::Result {
    f.write_char('"')?;
    let mut start = 0;
    for (i, byte) in s.bytes().enumerate() {
        // Only ASCII bytes need escaping, so both slice ends are UTF-8 boundaries.
        if byte >= b' ' && byte != b'"' && byte != b'\\' {
            continue;
        }
        if start < i {
            f.write_str(&s[start..i])?;
        }
        match byte {
            b'"' => f.write_str("\\\""),
            b'\\' => f.write_str("\\\\"),
            b'\n' => f.write_str("\\n"),
            b'\r' => f.write_str("\\r"),
            b'\t' => f.write_str("\\t"),
            b'\x08' => f.write_str("\\b"),
            b'\x0c' => f.write_str("\\f"),
            _ => write!(f, "\\u{byte:04x}"),
        }?;
        start = i + 1;
    }
    if start < s.len() {
        f.write_str(&s[start..])?;
    }
    f.write_char('"')
}

// A borrowed array lets a snapshot reuse its records without cloning a Value tree.
pub struct Array<'a>(pub &'a [Value]);

impl fmt::Display for Array<'_> {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_char('[')?;
        for (i, v) in self.0.iter().enumerate() {
            if i != 0 {
                f.write_char(',')?;
            }
            v.fmt(f)?;
        }
        f.write_char(']')
    }
}

impl fmt::Display for Value {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::String(s) => quote(s, f),
            Self::Null => f.write_str("null"),
            Self::Bool(b) => b.fmt(f),
            Self::Number(n) => n.fmt(f),
            Self::Decimal(n) => f.write_str(n),
            Self::Object(map) => {
                f.write_char('{')?;
                for (i, (k, v)) in map.iter().enumerate() {
                    if i != 0 {
                        f.write_char(',')?;
                    }
                    quote(k, f)?;
                    write!(f, ":{v}")?;
                }
                f.write_char('}')
            }
            Self::Array(values) => Array(values).fmt(f),
        }
    }
}

// Match Parser::parse: containers count as values, object keys do not.
pub fn value_count(value: &Value) -> usize {
    1 + match value {
        Value::Array(items) => items.iter().map(value_count).sum::<usize>(),
        Value::Object(fields) => fields.values().map(value_count).sum(),
        _ => 0,
    }
}

struct Parser<'a> {
    rest: &'a str,
    remaining: usize,
}

impl Parser<'_> {
    fn space(&mut self) {
        self.rest = self.rest.trim_start_matches([' ', '\n', '\t', '\r']);
    }
    fn take(&mut self, prefix: &str) -> bool {
        if let Some(rest) = self.rest.strip_prefix(prefix) {
            self.rest = rest;
            true
        } else {
            false
        }
    }
    fn digits(&mut self) -> Option<()> {
        let previous = self.rest.len();
        self.rest = self.rest.trim_start_matches(|c: char| c.is_ascii_digit());
        (self.rest.len() < previous).then_some(())
    }
    fn hex(&mut self) -> Option<u32> {
        let s = self.rest.get(..4)?;
        if !s.bytes().all(|c| c.is_ascii_hexdigit()) {
            return None;
        }
        self.rest = &self.rest[4..];
        u32::from_str_radix(s, 16).ok()
    }
    fn string(&mut self) -> Option<String> {
        if !self.take("\"") {
            return None;
        }
        let mut out = String::new();
        loop {
            let len = self
                .rest
                .find(|c: char| c <= '\x1f' || c == '"' || c == '\\')?;
            out.push_str(&self.rest[..len]);
            self.rest = &self.rest[len..];
            if self.take("\"") {
                return Some(out);
            }
            if !self.take("\\") {
                return None;
            }
            let escape = self.rest.get(..1)?;
            self.rest = &self.rest[1..];
            out.push(match escape {
                "\"" => '"',
                "\\" => '\\',
                "/" => '/',
                "b" => '\x08',
                "f" => '\x0c',
                "t" => '\t',
                "n" => '\n',
                "r" => '\r',
                "u" => {
                    let mut code = self.hex()?;
                    if (0xd800..=0xdbff).contains(&code) {
                        if !self.take("\\u") {
                            return None;
                        }
                        let low = self.hex()?;
                        if !(0xdc00..=0xdfff).contains(&low) {
                            return None;
                        }
                        code = 0x10000 + ((code - 0xd800) << 10) + low - 0xdc00;
                    }
                    char::from_u32(code)?
                }
                _ => return None,
            });
        }
    }
    fn parse(&mut self, depth: usize) -> Option<Value> {
        if depth > 48 || self.remaining == 0 {
            return None;
        }
        self.remaining -= 1;
        self.space();
        if self.take("{") {
            let mut map = BTreeMap::new();
            self.space();
            if !self.take("}") {
                loop {
                    self.space();
                    let key = self.string()?;
                    self.space();
                    if !self.take(":") || map.insert(key, self.parse(depth + 1)?).is_some() {
                        return None;
                    }
                    self.space();
                    if self.take("}") {
                        break;
                    }
                    if !self.take(",") {
                        return None;
                    }
                }
            }
            Some(Value::Object(map))
        } else if self.take("[") {
            let mut values = Vec::new();
            self.space();
            if !self.take("]") {
                loop {
                    values.push(self.parse(depth + 1)?);
                    self.space();
                    if self.take("]") {
                        break;
                    }
                    if !self.take(",") {
                        return None;
                    }
                }
            }
            Some(Value::Array(values))
        } else if self.rest.starts_with('"') {
            self.string().map(Value::String)
        } else if self.take("true") {
            Some(Value::Bool(true))
        } else if self.take("false") {
            Some(Value::Bool(false))
        } else if self.take("null") {
            Some(Value::Null)
        } else {
            let start = self.rest;
            self.take("-");
            if !self.take("0") {
                self.digits()?;
            }
            let fraction = self.take(".");
            if fraction {
                self.digits()?;
            }
            let exponent = self.take("e") || self.take("E");
            if exponent {
                if !self.take("-") {
                    self.take("+");
                }
                self.digits()?;
            }
            let literal = &start[..start.len() - self.rest.len()];
            if fraction || exponent {
                literal
                    .parse::<f64>()
                    .ok()?
                    .is_finite()
                    .then(|| Value::Decimal(literal.to_owned()))
            } else {
                literal.parse().ok().map(Value::Number)
            }
        }
    }
}

pub fn parse(input: &str) -> Option<Value> {
    let mut parser = Parser {
        rest: input,
        remaining: MAX_VALUES,
    };
    let value = parser.parse(0)?;
    parser.space();
    parser.rest.is_empty().then_some(value)
}

pub fn write_snapshot(writer: impl io::Write, value: &impl fmt::Display) -> io::Result<()> {
    use io::Write;
    let mut out = io::BufWriter::new(writer);
    writeln!(out, "{value}")?;
    // Drop ignores flush errors. The caller must not sync or rename a partial snapshot.
    out.flush()
}

pub fn send(writer: &mut impl io::Write, value: &Value) -> io::Result<()> {
    let mut line = value.to_string();
    if line.len() > MAX_LINE {
        let id = value.string("id").ok_or(io::ErrorKind::InvalidData)?;
        line = object! {"type":"error", "id":id, "code":"too_large", "message":"The response exceeds the control line limit"}.to_string();
        if line.len() > MAX_LINE {
            return Err(io::ErrorKind::InvalidData.into());
        }
    }
    line.push('\n');
    writer.write_all(line.as_bytes())
}

pub fn frame(reader: &mut impl BufRead, limit: usize) -> io::Result<Option<Value>> {
    loop {
        let mut bytes = Vec::new();
        let n = reader
            .by_ref()
            .take(limit as u64 + 1)
            .read_until(b'\n', &mut bytes)?;
        if n == 0 {
            return Ok(None);
        }
        if bytes.last() != Some(&b'\n') {
            return Err(io::ErrorKind::InvalidData.into());
        }
        if bytes.iter().all(u8::is_ascii_whitespace) {
            continue;
        }
        let value = std::str::from_utf8(&bytes)
            .ok()
            .and_then(parse)
            .ok_or(io::ErrorKind::InvalidData)?;
        return Ok(Some(value));
    }
}

#[cfg(test)]
mod tests {
    #[test]
    fn quotes_unicode_runs_in_bulk_and_escapes_json_controls() {
        use super::*;
        #[derive(Default)]
        struct Text {
            encoded: String,
            writes: usize,
        }
        impl fmt::Write for Text {
            fn write_str(&mut self, text: &str) -> fmt::Result {
                self.writes += 1;
                self.encoded.push_str(text);
                Ok(())
            }
        }
        let run = "源/café/𐀀".repeat(512);
        let input = Value::String(format!("{run}\"\\\n\r\t\x08\x0c\0\x1f{run}"));
        let mut out = Text::default();
        write!(out, "{input}").unwrap();
        assert_eq!(
            out.encoded,
            format!(r#""{run}\"\\\n\r\t\b\f\u0000\u001f{run}""#)
        );
        assert!(parse(&out.encoded).unwrap() == input);
        assert!(out.writes < 32, "{} formatter writes", out.writes);
    }

    #[test]
    fn snapshot_batches_small_writes_and_propagates_flush_failures() {
        use super::*;
        #[derive(Default)]
        struct Output {
            bytes: Vec<u8>,
            writes: usize,
            fail_flush: bool,
        }
        impl io::Write for Output {
            fn write(&mut self, data: &[u8]) -> io::Result<usize> {
                self.writes += 1;
                self.bytes.extend_from_slice(data);
                Ok(data.len())
            }
            fn flush(&mut self) -> io::Result<()> {
                if self.fail_flush {
                    return Err(io::ErrorKind::WriteZero.into());
                }
                Ok(())
            }
        }
        let state = object! {"workspaces":vec![object! {"name":"café", "path":"C:\\test"}; 1024]};
        let mut out = Output::default();
        write_snapshot(&mut out, &state).unwrap();
        assert_eq!(out.bytes, format!("{state}\n").as_bytes());
        assert!(
            out.writes <= out.bytes.len().div_ceil(4096),
            "{} writes",
            out.writes
        );
        out.fail_flush = true;
        assert_eq!(
            write_snapshot(&mut out, &state).unwrap_err().kind(),
            io::ErrorKind::WriteZero
        );
    }

    #[test]
    fn bounds_lines_and_leaves_opaque_bytes() {
        use super::frame;
        let mut data = &b"\r\n{}\n\xff\x00"[..];
        assert!(frame(&mut data, 2).unwrap().unwrap() == object! {});
        assert_eq!(data, b"\xff\x00");
        assert!(frame(&mut &b"{} \n"[..], 2).is_err());
        assert!(frame(&mut &b"{}"[..], 2).is_err());
    }
    #[test]
    fn finite_settings_decimals_do_not_coerce_integer_control_fields() {
        use super::{Value, parse};
        for text in ["0.5", "1.25e-3", "1E+2", "-1.000", "-0.125", "123456789.75"] {
            let value = parse(text).unwrap();
            assert_eq!(value.to_string(), text);
            assert!(!matches!(value, Value::Number(_)));
        }
        for text in ["-", "1.", "-.5", ".3", "1.e2", "1e", "1e-", "1e999", "01.9"] {
            assert!(parse(text).is_none(), "{text}");
        }
    }

    #[test]
    fn strings_and_structure() {
        use super::parse;
        let data =
            parse(r#"{"path":"C:\\dir\n\ud800\udc00", "items":[false,null,{},42]}"#).unwrap();
        assert_eq!(data.string("path"), Some("C:\\dir\n\u{10000}"));
        assert!(parse(&data.to_string()).unwrap() == data);
        for input in [
            r#"{"a":1,"\u0061":2}"#,
            "{}[]",
            "01",
            "[1,]",
            r#""\ud800""#,
            "[true false]",
        ] {
            assert!(parse(input).is_none());
        }
        assert!(parse(&"[".repeat(100_000)).is_none());
    }
}
