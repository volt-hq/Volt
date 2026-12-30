//! A reconnect request restarts the relay actor; only a subsequent connected
//! observation confirms it. Initial registration is Iroh's responsibility.
use crate::journal;
use std::{
    path::Path,
    time::{Duration, Instant},
};

#[derive(Default)]
pub enum Monitor {
    #[default]
    Initial,
    Connected,
    Retry(Instant),
    Confirm(Instant),
}

impl Monitor {
    pub fn observe(&mut self, active: bool, connected: bool, now: Instant, dir: &Path) -> bool {
        if !active {
            *self = Self::Initial;
        } else if connected {
            if matches!(self, Self::Retry(_) | Self::Confirm(_)) {
                journal::log(dir, "info", "Iroh relay registration recovered");
            }
            *self = Self::Connected;
        } else {
            match self {
                Self::Connected => {
                    journal::log(
                        dir,
                        "warn",
                        "Iroh relay registration lost; scheduling recovery",
                    );
                    *self = Self::Retry(now + Duration::from_secs(15));
                }
                Self::Retry(at) if now >= *at => {
                    journal::log(dir, "info", "Requested Iroh relay registration reconnect");
                    *self = Self::Confirm(now + Duration::from_secs(15));
                    return true;
                }
                Self::Confirm(at) if now >= *at => {
                    journal::log(
                        dir,
                        "warn",
                        "Iroh relay registration recovery not confirmed",
                    );
                    *self = Self::Retry(now + Duration::from_secs(30));
                }
                _ => (),
            }
        }
        false
    }
}
