//! Control protocol v11, shared with coding-agent/src/daemon/control-protocol.ts.
use crate::wire::Value;
use sha2::{Digest, Sha256};
use std::io;

#[cfg(unix)]
pub(crate) fn random<const N: usize>() -> io::Result<[u8; N]> {
    use std::io::Read;
    let mut bytes = [0; N];
    std::fs::File::open("/dev/urandom")?.read_exact(&mut bytes)?;
    Ok(bytes)
}

#[cfg(windows)]
pub(crate) fn random<const N: usize>() -> io::Result<[u8; N]> {
    #[link(name = "bcrypt")]
    unsafe extern "system" {
        fn BCryptGenRandom(
            handle: *mut std::ffi::c_void,
            buffer: *mut u8,
            len: u32,
            flags: u32,
        ) -> i32;
    }
    const BCRYPT_USE_SYSTEM_PREFERRED_RNG: u32 = 2;
    let mut bytes = [0; N];
    // SAFETY: the system provider takes a null handle, writes exactly N bytes
    // synchronously and does not retain the buffer.
    let result = unsafe {
        BCryptGenRandom(
            std::ptr::null_mut(),
            bytes.as_mut_ptr(),
            N.try_into().unwrap(),
            BCRYPT_USE_SYSTEM_PREFERRED_RNG,
        )
    };
    if result < 0 {
        return Err(io::Error::other("system random generator failed"));
    }
    Ok(bytes)
}

pub fn uuid() -> io::Result<String> {
    let mut bytes = random::<16>()?;
    bytes[6] = (bytes[6] & 0xf) | 0x40;
    bytes[8] = (bytes[8] & 0x3f) | 0x80;
    let s = format!("{:032x}", u128::from_be_bytes(bytes));
    Ok(format!(
        "{}-{}-{}-{}-{}",
        &s[..8],
        &s[8..12],
        &s[12..16],
        &s[16..20],
        &s[20..]
    ))
}

// Unpadded base64url for control proofs and V1 pairing tickets.
pub(crate) fn encode(bytes: &[u8]) -> String {
    const DIGITS: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
    let mut encoded = String::with_capacity((bytes.len() * 8).div_ceil(6));
    let mut bits = 0u16;
    let mut len = 0;
    for &byte in bytes {
        bits = (bits << 8) | u16::from(byte);
        len += 8;
        while len >= 6 {
            len -= 6;
            encoded.push(DIGITS[((bits >> len) & 63) as usize] as char);
        }
    }
    if len != 0 {
        encoded.push(DIGITS[((bits << (6 - len)) & 63) as usize] as char);
    }
    encoded
}

pub fn token() -> io::Result<String> {
    Ok(encode(&random::<32>()?))
}

pub fn pairing_secret() -> io::Result<String> {
    Ok(encode(&random::<24>()?))
}

// RFC 2104 with SHA-256. The keys are always daemon-issued ASCII tokens
// shorter than one SHA-256 block. The string itself (not decoded) is the key.
pub fn hmac(key: &[u8], message: &[u8]) -> [u8; 32] {
    assert!(key.len() <= 64);
    let mut inner = [0x36; 64];
    let mut outer = [0x5c; 64];
    for (i, b) in key.iter().copied().enumerate() {
        inner[i] ^= b;
        outer[i] ^= b;
    }
    let digest = Sha256::new()
        .chain_update(inner)
        .chain_update(message)
        .finalize();
    Sha256::new()
        .chain_update(outer)
        .chain_update(digest)
        .finalize()
        .into()
}

fn valid_nonce(nonce: &str) -> bool {
    (32..=128).contains(&nonce.len())
        && nonce
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_'))
}

fn sign(key: &str, role: &str, party: &str, path: &str, challenge: &str, nonce: &str) -> String {
    let payload = Value::Array(
        ["volt-hello", role, party, path, challenge, nonce]
            .into_iter()
            .map(Value::from)
            .collect(),
    );
    encode(&hmac(key.as_bytes(), payload.to_string().as_bytes()))
}

pub fn matches(expected: &str, presented: &str) -> bool {
    if presented.len() != expected.len() {
        return false;
    }
    let mut difference = 0u8;
    for (a, b) in expected.bytes().zip(presented.bytes()) {
        difference |= std::hint::black_box(a ^ b);
    }
    difference == 0
}

pub fn control(key: &str, path: &str, challenge: &str) -> Option<(Value, String)> {
    // Rust and TypeScript issue 32-byte tokens and UUIDs respectively.
    if !valid_nonce(challenge) || !valid_nonce(key) || key.len() > 64 {
        return None;
    }
    let nonce = token().ok()?;
    let mac = sign(key, "control", "client", path, challenge, &nonce);
    let expected = sign(key, "control", "daemon", path, challenge, &nonce);
    Some((crate::wire::object! {"nonce":nonce,"mac":mac}, expected))
}

pub fn answer(key: &str, role: &str, path: &str, challenge: &str, proof: &Value) -> Option<String> {
    let nonce = proof.string("nonce")?;
    if !proof.only(&["nonce", "mac"]) || !valid_nonce(nonce) {
        return None;
    }
    let expected = sign(key, role, "client", path, challenge, nonce);
    matches(&expected, proof.string("mac")?)
        .then(|| sign(key, role, "daemon", path, challenge, nonce))
}
