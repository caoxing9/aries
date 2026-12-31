use super::*;

#[test]
fn it_looks_again_less_often_while_something_waits() {
    let start = Instant::now();
    let mut outbox = Outbox::default();
    let mut now = Instant::now();
    let mut pauses = Vec::new();
    for _ in 0..5 {
        assert!(outbox.begin(now));
        assert!(!outbox.begin(now));
        outbox.end(true, now);
        let next = outbox.next.unwrap();
        pauses.push(next.duration_since(now).as_secs());
        now = next;
    }
    assert_eq!(pauses, [60, 120, 240, 300, 300]);
    assert!(outbox.begin(now));
    outbox.end(false, now);
    assert!(!outbox.begin(now + LONGEST_PAUSE));
    assert!(now > start);
}

#[test]
fn a_sign_in_while_it_sends_is_not_forgotten() {
    let mut outbox = Outbox::default();
    assert!(outbox.begin(Instant::now()));
    outbox.send_soon();
    let now = Instant::now();
    outbox.end(true, now);
    assert!(outbox.begin(now));
}

#[test]
fn only_what_surely_never_left_waits() {
    let failed = |code| {
        Delivery::of(&Err(Failure {
            code,
            said: "said".into(),
            last_words: "why".into(),
        }))
    };
    assert!(matches!(failed(Some(75)), Delivery::Waiting(why) if why == "why"));
    assert!(matches!(failed(Some(77)), Delivery::Waiting(_)));
    assert!(matches!(failed(Some(1)), Delivery::Failed(why) if why == "said"));
    assert!(matches!(failed(None), Delivery::Failed(_)));
}

#[test]
fn a_reply_a_week_old_is_given_up() {
    let home = tempfile::tempdir().unwrap();
    let now = Utc::now();
    let mut state = crate::state::State::default();
    let reply = |age: TimeDelta| json!({"action":"reply","text":"x","waiting":"asleep","at":(now - age).to_rfc3339()});
    state.runs.insert(
        "s".into(),
        vec![json!({"id":"r","replies":[reply(TimeDelta::days(8)), reply(TimeDelta::hours(8))]})],
    );
    let host = Host::new(home.path().to_owned(), state).unwrap();
    let letters = waiting(&host);
    assert_eq!(
        letters
            .iter()
            .map(|letter| letter.index)
            .collect::<Vec<_>>(),
        [0, 1]
    );
    assert!(matches!(
        prepared(&host, &letters[0], now),
        Attempt::TooOld(_)
    ));
    assert!(matches!(
        prepared(&host, &letters[1], now),
        Attempt::NobodyToSendIt
    ));
}
