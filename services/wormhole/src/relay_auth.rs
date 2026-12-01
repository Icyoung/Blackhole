use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine as _};
use hmac::{Hmac, Mac};
use sha2::Sha256;
use std::time::{SystemTime, UNIX_EPOCH};

pub const PROTOCOL: &str = "blackhole-relay-v1";
pub const SESSION_PREFIX: &str = "BH-";
const VOYAGER_LIFETIME: u64 = 30 * 24 * 60 * 60;

#[derive(Clone)]
pub struct Grants(Hmac<Sha256>);

impl Grants {
    pub fn new(key: &str) -> Self {
        Self(Hmac::new_from_slice(key.as_bytes()).expect("valid HMAC key"))
    }

    fn sign(&self, claim: &str) -> String {
        let mut mac = self.0.clone();
        mac.update(claim.as_bytes());
        format!(
            "{claim}.{}",
            URL_SAFE_NO_PAD.encode(mac.finalize().into_bytes())
        )
    }

    fn verify<'a>(&self, credential: &'a str) -> Option<&'a str> {
        let (claim, signature) = credential.rsplit_once('.')?;
        let mut mac = self.0.clone();
        mac.update(claim.as_bytes());
        mac.verify_slice(&URL_SAFE_NO_PAD.decode(signature).ok()?)
            .ok()?;
        Some(claim)
    }

    pub fn issue_host(&self, session: &str) -> String {
        self.sign(&format!("h.{session}"))
    }

    pub fn host_session<'a>(&self, credential: &'a str) -> Option<&'a str> {
        self.verify(credential)?.strip_prefix("h.")
    }

    pub fn issue_voyager(&self, session: &str, device: &str) -> String {
        self.sign(&format!(
            "v.{session}.{device}.{}",
            now() + VOYAGER_LIFETIME
        ))
    }

    pub fn voyager_device<'a>(&self, credential: &'a str, session: &str) -> Option<&'a str> {
        let mut fields = self.verify(credential)?.split('.');
        if fields.next()? != "v" || fields.next()? != session {
            return None;
        }
        let device = fields.next()?;
        let expires = fields.next()?.parse::<u64>().ok()?;
        (!device.is_empty() && expires > now() && fields.next().is_none()).then_some(device)
    }
}

fn now() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_secs()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn grants_are_verified_by_role_session_and_signer() {
        let grants = Grants::new("fixture-managed-key");
        let other = Grants::new("different-fixture-managed-key");
        let host = grants.issue_host("BH-EXAMPLE");
        let voyager = grants.issue_voyager("BH-EXAMPLE", "device-key");
        assert_eq!(grants.host_session(&host), Some("BH-EXAMPLE"));
        assert_eq!(
            grants.voyager_device(&voyager, "BH-EXAMPLE"),
            Some("device-key")
        );
        assert_eq!(grants.host_session(&voyager), None);
        assert_eq!(grants.voyager_device(&host, "BH-EXAMPLE"), None);
        assert_eq!(grants.voyager_device(&voyager, "BH-DIFFERENT"), None);
        assert_eq!(other.host_session(&host), None);
        assert_eq!(
            grants.voyager_device(&grants.sign("v.BH-EXAMPLE.device-key.1"), "BH-EXAMPLE"),
            None
        );
    }
}
