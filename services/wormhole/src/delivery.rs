use std::sync::Arc;

use axum::extract::ws::Message;
use tokio::sync::{mpsc, watch, OwnedSemaphorePermit, Semaphore};

const MAX_QUEUED_MESSAGES: usize = 512;
const MAX_QUEUED_BYTES: usize = 64 * 1024 * 1024;

#[derive(Clone, Debug)]
pub struct RelayPeer {
    outbound: mpsc::Sender<QueuedMessage>,
    budget: Arc<Semaphore>,
    overloaded: watch::Sender<bool>,
}

pub struct QueuedMessage {
    pub message: Message,
    pub budget: OwnedSemaphorePermit,
}

impl RelayPeer {
    pub fn channel() -> (Self, mpsc::Receiver<QueuedMessage>, watch::Receiver<bool>) {
        Self::with_limits(MAX_QUEUED_MESSAGES, MAX_QUEUED_BYTES)
    }

    fn with_limits(
        messages: usize,
        bytes: usize,
    ) -> (Self, mpsc::Receiver<QueuedMessage>, watch::Receiver<bool>) {
        let (outbound, receiver) = mpsc::channel(messages);
        let (overloaded, overload_events) = watch::channel(false);
        let peer = Self {
            outbound,
            budget: Arc::new(Semaphore::new(bytes)),
            overloaded,
        };
        (peer, receiver, overload_events)
    }

    pub fn send(&self, message: Message) -> Result<(), ()> {
        if *self.overloaded.borrow() || self.outbound.is_closed() {
            return Err(());
        }
        let bytes = match &message {
            Message::Text(text) => text.len(),
            Message::Binary(bytes) | Message::Ping(bytes) | Message::Pong(bytes) => bytes.len(),
            Message::Close(_) => 0,
        };
        if let Ok(budget) = self
            .budget
            .clone()
            .try_acquire_many_owned(bytes.max(1) as u32)
        {
            if self
                .outbound
                .try_send(QueuedMessage { message, budget })
                .is_ok()
            {
                return Ok(());
            }
        }

        // Dropping a control message or a terminal update would leave a live
        // client with stale state. Let the socket owner close and resync.
        self.overloaded.send_replace(true);
        Err(())
    }

    pub fn same_channel(&self, other: &Self) -> bool {
        self.outbound.same_channel(&other.outbound)
    }
}

// Version 1, relay-routed snapshot (8), 32-byte pairing ID, ordinary snapshot.
const SNAPSHOT_ENVELOPE: [u8; 4] = [1, 8, 0, 32];

pub fn is_routed_snapshot(data: &[u8]) -> bool {
    data.starts_with(&SNAPSHOT_ENVELOPE[..2])
}

pub fn decode_routed_snapshot(data: &[u8]) -> Option<(&str, &[u8])> {
    let payload = data.strip_prefix(&SNAPSHOT_ENVELOPE)?;
    let (recipient, snapshot) = payload.split_at_checked(32)?;
    let recipient = std::str::from_utf8(recipient).ok()?;
    (recipient.bytes().all(|byte| byte.is_ascii_hexdigit()) && snapshot.starts_with(&[1, 7]))
        .then_some((recipient, snapshot))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn slow_peers_are_closed_on_queue_overflow_without_blocking_other_peers() {
        for (messages, bytes) in [(1, 16), (4, 4)] {
            let (slow, mut slow_rx, mut overload) = RelayPeer::with_limits(messages, bytes);
            let (healthy, mut healthy_rx, healthy_overload) =
                RelayPeer::with_limits(messages, bytes);
            let msg = Message::Text("data".into());
            slow.send(msg.clone()).unwrap();
            healthy.send(msg.clone()).unwrap();
            drop(healthy_rx.recv().await.unwrap());

            assert!(slow.send(msg.clone()).is_err());
            assert!(*overload.wait_for(|&overloaded| overloaded).await.unwrap());
            drop(slow_rx.recv().await.unwrap());
            assert!(slow.send(msg.clone()).is_err());

            healthy.send(msg).unwrap();
            assert!(!*healthy_overload.borrow());
        }
    }

    #[test]
    fn snapshot_envelope_does_not_accept_truncated_or_unframed_data() {
        let mut frame = SNAPSHOT_ENVELOPE.to_vec();
        frame.extend_from_slice(b"0123456789abcdef0123456789abcdef");
        assert!(is_routed_snapshot(&frame));
        assert!(decode_routed_snapshot(&frame).is_none());
        frame.extend_from_slice(&[1, 7, 0, 1, b'A']);
        assert_eq!(
            decode_routed_snapshot(&frame),
            Some(("0123456789abcdef0123456789abcdef", &[1, 7, 0, 1, b'A'][..]))
        );
    }
}
