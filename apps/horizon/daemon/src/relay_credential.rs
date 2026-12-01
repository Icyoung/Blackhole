use serde::{Deserialize, Serialize};
use std::fs;
use std::io::{self, Write};
use std::path::Path;

pub const PROTOCOL: &str = "blackhole-relay-v1";

#[derive(Deserialize, Serialize)]
struct RelayCredential {
    relay: String,
    credential: String,
}

pub fn load(dir: &Path, relay: &str) -> io::Result<Option<String>> {
    match fs::read(dir.join("relay-credential.json")) {
        Ok(bytes) => {
            let saved: RelayCredential = serde_json::from_slice(&bytes)?;
            Ok((saved.relay == relay).then_some(saved.credential))
        }
        Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(None),
        Err(error) => Err(error),
    }
}

pub fn save(dir: &Path, relay: &str, credential: &str) -> io::Result<()> {
    fs::create_dir_all(dir)?;
    let path = dir.join("relay-credential.json");
    let pending = dir.join("relay-credential.tmp");
    let mut options = fs::OpenOptions::new();
    options.write(true).create(true).truncate(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    let mut file = options.open(&pending)?;
    let data = serde_json::to_vec(&RelayCredential {
        relay: relay.into(),
        credential: credential.into(),
    })?;
    file.write_all(&data)?;
    file.sync_all()?;
    drop(file);
    fs::rename(pending, path)
}

pub fn invalidate(dir: &Path) -> io::Result<()> {
    fs::rename(
        dir.join("relay-credential.json"),
        dir.join("relay-credential.invalid"),
    )
}
