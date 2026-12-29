use super::{
    compat::legacy_compactions,
    session::{MAX_CONSECUTIVE_OUT_FRAMES, next_writer_message},
};
use crate::host::envelope;
use serde_json::json;
use tokio::sync::mpsc;
use tokio_tungstenite::tungstenite::Message;

#[test]
fn legacy_live_compaction_never_announces_an_unsuccessful_result_as_success() {
    for (status, message) in [
        ("loading", "Context compaction started"),
        ("failed", "Context compaction failed"),
        ("canceled", "Context compaction canceled"),
        ("unconfirmed", "Context compaction unconfirmed"),
    ] {
        let mut frame = envelope(
            "agent_stream",
            json!({"event":{"type":"timeline",
            "item":{"type":"compaction","status":status}}}),
        );
        legacy_compactions(&mut frame);
        assert_eq!(
            frame["message"]["payload"]["event"]["item"],
            json!({"type":"notification","message":message})
        );
    }
}

#[tokio::test]
async fn next_writer_message_does_not_starve_downloads_under_saturated_out_rx() {
    let (out_tx, mut out_rx) = mpsc::channel::<Message>(32);
    let (dl_tx, mut dl_rx) = mpsc::channel::<Message>(8);
    for i in 0..20 {
        out_tx
            .send(Message::text(format!("out-{i}")))
            .await
            .unwrap();
    }
    dl_tx.send(Message::binary(vec![0x11, 1])).await.unwrap();
    dl_tx.send(Message::binary(vec![0x11, 2])).await.unwrap();
    let mut dl_open = true;
    let mut out_streak = 0usize;
    let mut saw_dl = 0usize;
    for _ in 0..(MAX_CONSECUTIVE_OUT_FRAMES * 2 + 4) {
        let msg = next_writer_message(&mut out_rx, &mut dl_rx, &mut dl_open, &mut out_streak)
            .await
            .unwrap();
        if matches!(msg, Message::Binary(_)) {
            saw_dl += 1;
        }
    }
    assert_eq!(saw_dl, 2);
}
