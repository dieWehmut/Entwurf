use sha2::{Digest, Sha256};
use std::time::{Duration, Instant};
use uuid::Uuid;

pub const CODE_TTL: Duration = Duration::from_secs(300);
pub const SESSION_TTL: Duration = Duration::from_secs(3600);

pub enum Session {
    Waiting {
        code: String,
        attempts: u8,
        expires: Instant,
    },
    Paired {
        digest: [u8; 32],
        expires: Instant,
    },
    Closed,
}

impl Session {
    pub fn start() -> (String, Self) {
        let code = (100_000 + Uuid::new_v4().as_u128() % 900_000).to_string();
        let session = Self::Waiting {
            code: code.clone(),
            attempts: 5,
            expires: Instant::now() + CODE_TTL,
        };
        (code, session)
    }

    pub fn pair(&mut self, input: &str) -> Option<String> {
        let Self::Waiting {
            code,
            attempts,
            expires,
        } = self
        else {
            return None;
        };
        if Instant::now() >= *expires || *attempts == 0 {
            *self = Self::Closed;
            return None;
        }
        *attempts -= 1;
        if input != code {
            return None;
        }
        let token = format!("{}{}", Uuid::new_v4().simple(), Uuid::new_v4().simple());
        *self = Self::Paired {
            digest: Sha256::digest(&token).into(),
            expires: Instant::now() + SESSION_TTL,
        };
        Some(token)
    }

    pub fn accepts(&self, token: &str) -> bool {
        matches!(self, Self::Paired { digest, expires }
            if Instant::now() < *expires && Sha256::digest(token).as_slice() == digest)
    }
}
