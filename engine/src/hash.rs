//! Exact-duplicate hashing: cheap head+tail fingerprint first, full BLAKE3 only on collisions.

use std::fs::File;
use std::io::{Read, Seek, SeekFrom};
use std::path::Path;
use xxhash_rust::xxh3::Xxh3;

pub const SAMPLE: u64 = 64 * 1024;

pub struct Partial {
    pub partial: String,
    /// Small files are read completely, so their full hash comes for free.
    pub full: Option<String>,
}

pub fn partial_hash(path: &Path, size: u64) -> std::io::Result<Partial> {
    let mut f = File::open(path)?;
    let mut h = Xxh3::new();
    h.update(&size.to_le_bytes());
    if size <= SAMPLE * 2 {
        let mut buf = Vec::with_capacity(size as usize);
        f.read_to_end(&mut buf)?;
        h.update(&buf);
        let full = blake3::hash(&buf).to_hex().to_string();
        return Ok(Partial { partial: format!("{:016x}", h.digest()), full: Some(full) });
    }
    let mut buf = vec![0u8; SAMPLE as usize];
    f.read_exact(&mut buf)?;
    h.update(&buf);
    f.seek(SeekFrom::Start(size - SAMPLE))?;
    f.read_exact(&mut buf)?;
    h.update(&buf);
    Ok(Partial { partial: format!("{:016x}", h.digest()), full: None })
}

pub fn full_hash(path: &Path, on_bytes: &dyn Fn(u64)) -> std::io::Result<String> {
    let mut f = File::open(path)?;
    let mut h = blake3::Hasher::new();
    let mut buf = vec![0u8; 1 << 20];
    loop {
        let n = f.read(&mut buf)?;
        if n == 0 {
            break;
        }
        h.update(&buf[..n]);
        on_bytes(n as u64);
    }
    Ok(h.finalize().to_hex().to_string())
}
