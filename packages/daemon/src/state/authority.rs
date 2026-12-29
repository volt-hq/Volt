//! Persisted settings only. These checks never contact a broker or make a
//! credential usable. Match daemon/relay-credential.ts for stored origins.
use super::{HashSet, MAX_GENERATION, Value};
use std::net::{Ipv4Addr, Ipv6Addr};

const CANARY: &[&str] = &["127.0.0.1:8085", "localhost:8085", "[::1]:8085"];
const LOCAL_RELAY: &[&str] = &["127.0.0.1:3340"];

// A persisted origin is an ASCII host (international names are stored in
// their ASCII form), optional port, no credentials, path, query or fragment.
// Compare canonical hosts and ports so aliases don't defeat duplicate checks.
fn origin(url: &Value, local: &[&str]) -> Option<String> {
    let url = url.text()?.to_ascii_lowercase();
    let (scheme, host) = url.split_once("://")?;
    let host = host.strip_suffix('/').unwrap_or(host);
    if scheme == "http" && local.contains(&host) {
        return Some(format!("http://{host}"));
    }
    if scheme != "https" {
        return None;
    }
    let (host, port) = if let Some(v6) = host.strip_prefix('[') {
        let (addr, rest) = v6.split_once(']')?;
        (format!("[{}]", addr.parse::<Ipv6Addr>().ok()?), rest)
    } else {
        let (name, rest) = host.split_at(host.find(':').unwrap_or(host.len()));
        let domain = name.strip_suffix('.').unwrap_or(name);
        if domain.split('.').any(|label| {
            label.is_empty()
                || !label
                    .bytes()
                    .all(|b| b.is_ascii_alphanumeric() || b"-_".contains(&b))
        }) {
            return None;
        }
        let last = domain.rsplit('.').next()?;
        if last.bytes().all(|b| b.is_ascii_digit())
            || last
                .strip_prefix("0x")
                .is_some_and(|s| s.bytes().all(|b| b.is_ascii_hexdigit()))
        {
            (name.parse::<Ipv4Addr>().ok()?.to_string(), rest)
        } else {
            (name.to_owned(), rest)
        }
    };
    let port = if port.is_empty() {
        443
    } else {
        let port = port.strip_prefix(':')?;
        if !port.bytes().all(|b| b.is_ascii_digit()) {
            return None;
        }
        port.parse::<u16>().ok()?
    };
    Some(format!("https://{host}:{port}"))
}

fn origins(record: &Value) -> bool {
    let Some(Value::Array(urls)) = record.get("relayUrls") else {
        return false;
    };
    let mut seen = HashSet::new();
    record
        .get("serviceUrl")
        .and_then(|url| origin(url, CANARY))
        .is_some()
        && (1..=8).contains(&urls.len())
        && urls
            .iter()
            .all(|url| origin(url, LOCAL_RELAY).is_some_and(|s| seen.insert(s)))
}

fn node_id(value: &Value) -> bool {
    value
        .text()
        .is_some_and(|id| id.len() == 64 && super::lower_hex(id))
}

fn token(value: &Value) -> bool {
    value.text().is_some_and(|s| {
        (16..=128).contains(&s.encode_utf16().count())
            && !s.contains(['\0', '\u{feff}'])
            && !s.chars().any(char::is_whitespace)
    })
}

fn base64url(s: &str) -> bool {
    !s.is_empty()
        && s.bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"_-".contains(&b))
}

fn secret(value: &Value, prefix: &str) -> bool {
    value
        .text()
        .and_then(|s| s.strip_prefix(prefix))
        .is_some_and(|s| s.len() == 43 && base64url(s))
}

fn claim_id(value: &Value) -> bool {
    value.text().is_some_and(|s| s.len() == 24 && base64url(s))
}

fn expiry(value: &Value) -> bool {
    matches!(value, Value::Number(1..=MAX_GENERATION))
}

fn credential(record: &Value) -> bool {
    record.only(&[
        "schemaVersion",
        "serviceUrl",
        "relayUrls",
        "endpointNodeId",
        "endpointId",
        "grantId",
        "accessToken",
        "accessTokenExpiresAt",
        "refreshToken",
    ]) && record.get("schemaVersion") == Some(&Value::Number(2))
        && origins(record)
        && record.get("endpointNodeId").is_some_and(node_id)
        && record.get("endpointId").is_some_and(token)
        && record.get("grantId").is_some_and(token)
        && record.get("accessTokenExpiresAt").is_some_and(expiry)
        && record
            .get("refreshToken")
            .is_some_and(|v| secret(v, "vrr_"))
        && record.string("accessToken").is_some_and(|s| {
            (16..=8192).contains(&s.len())
                && s.split('.').count() == 3
                && s.split('.').all(base64url)
        })
}

fn claim(record: &Value) -> bool {
    record.only(&[
        "schemaVersion",
        "serviceUrl",
        "relayUrls",
        "hostNodeId",
        "claimSecret",
        "bootstrapRefreshToken",
        "clientNodeId",
        "claimId",
        "expiresAt",
    ]) && record.get("schemaVersion") == Some(&Value::Number(1))
        && origins(record)
        && record.get("hostNodeId").is_some_and(node_id)
        && record.get("clientNodeId").is_none_or(node_id)
        && record.get("claimSecret").is_some_and(|v| secret(v, "vpc_"))
        && record
            .get("bootstrapRefreshToken")
            .is_none_or(|v| secret(v, "vrr_"))
        && record.get("claimId").is_some() == record.get("expiresAt").is_some()
        && record.get("claimId").is_none_or(claim_id)
        && record.get("expiresAt").is_none_or(expiry)
}

fn endpoint(record: &Value) -> bool {
    record.only(&[
        "schemaVersion",
        "claimId",
        "nodeId",
        "endpointId",
        "revocationPending",
    ]) && record.get("schemaVersion") == Some(&Value::Number(1))
        && record.get("claimId").is_some_and(claim_id)
        && record.get("nodeId").is_some_and(node_id)
        && record.get("endpointId").is_some_and(token)
        && matches!(record.get("revocationPending"), Some(Value::Bool(_)))
}

pub(super) fn requires_broker(settings: &Value, node: &str) -> bool {
    settings
        .get("relayCredentialClaim")
        .and_then(|c| c.string("clientNodeId"))
        == Some(node)
        || matches!(settings.get("relayCredentialAppEndpoints"), Some(Value::Array(endpoints))
            if endpoints.iter().any(|e| e.string("nodeId") == Some(node)))
}

fn cleanup(record: &Value) -> bool {
    record.only(&["retention", "pruneOnStart", "regenerableIgnored"])
        && matches!(record.get("pruneOnStart"), None | Some(Value::Bool(_)))
        && record.get("retention").is_none_or(|r| {
            r.only(&["enabled", "ttlMs"])
                && matches!(r.get("enabled"), Some(Value::Bool(_)))
                && matches!(r.get("ttlMs"), Some(Value::Number(1..=MAX_GENERATION)))
        })
        && record.get("regenerableIgnored").is_none_or(|v| {
            matches!(v, Value::Array(patterns) if patterns.len() <= 100 && patterns.iter().all(|pattern|
                pattern.text().is_some_and(|s| !s.trim().is_empty() && s.encode_utf16().count() <= 256)))
        })
}

pub(super) fn settings(value: Option<&Value>) -> Option<Value> {
    let mut fields = match value {
        Some(settings) => settings.fields()?.clone(),
        None => Default::default(),
    };
    fields
        .entry("detachedRuntimeTtlMs".to_owned())
        .or_insert(Value::Number(super::DEFAULT_DETACHED_RUNTIME_TTL_MS));
    if !fields.iter().all(|(key, value)| match key.as_str() {
        "detachedRuntimeTtlMs" => matches!(value, Value::Number(1..)),
        "themeName" => value.text().is_some(),
        "keepAwakeEnabled" | "themeTokenPush" => matches!(value, Value::Bool(_)),
        "relayAuthToken" => value.text().is_some_and(|s| !s.is_empty()),
        "relayCredential" | "relayCredentialRevocation" => credential(value),
        "relayCredentialClaim" => claim(value),
        "relayCredentialAppEndpoints" => {
            matches!(value, Value::Array(records) if records.iter().all(endpoint))
        }
        "worktreeCleanup" => cleanup(value),
        "irohBindPort" => true,
        _ => false,
    }) {
        return None;
    }
    // The optional port is a restart hint, not authority. As in parseVoltdState,
    // an invalid hint is omitted rather than preventing recovery of the host.
    if !matches!(fields.get("irohBindPort"), Some(Value::Number(1..=65535))) {
        fields.remove("irohBindPort");
    }
    Some(Value::Object(fields))
}
