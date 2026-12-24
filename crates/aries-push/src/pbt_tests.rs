//! Property-based tests for `aries-push` derived from git bug-fix history (P27).
//! Deterministic xorshift64 PRNG, zero external dependencies.

use super::*;
use std::collections::HashSet;

struct Rng(u64);
impl Rng {
    fn new(seed: u64) -> Self {
        Self(seed.max(1))
    }
    fn next_u64(&mut self) -> u64 {
        let mut x = self.0;
        x ^= x << 13;
        x ^= x >> 7;
        x ^= x << 17;
        self.0 = x;
        x
    }
    fn usize(&mut self, bound: usize) -> usize {
        (self.next_u64() as usize) % bound
    }
    fn bool(&mut self) -> bool {
        (self.next_u64() & 1) == 1
    }
}

fn wants_with(token: &str, pairing: &str) -> Wants {
    Wants {
        token: token.to_owned(),
        env: "production".to_owned(),
        pairing: pairing.to_owned(),
        ..Wants::default()
    }
}

#[test]
fn p27_record_apns_token_uniqueness_and_forget_authorization() {
    let mut rng = Rng::new(0xA21E_5270);
    let devices = ["dev-a", "dev-b", "dev-c", "dev-d", "dev-e"];
    let tokens = ["", "aa11", "bb22", "cc33", "dd44"];
    let pairings = ["pair-1", "pair-2", "pair-3"];

    for trial in 0..80 {
        let mut rec = Record::default();
        for _step in 0..40 {
            match rng.usize(3) {
                0 => {
                    // register(device, Wants)
                    let dev = devices[rng.usize(devices.len())];
                    let tok = tokens[rng.usize(tokens.len())];
                    let pair = pairings[rng.usize(pairings.len())];
                    let before_others: Vec<_> = rec
                        .devices
                        .iter()
                        .filter(|(d, _)| d != dev)
                        .cloned()
                        .collect();
                    rec.register(dev, wants_with(tok, pair));
                    if tok.is_empty() {
                        // Empty token removes `dev` without affecting any other device
                        assert!(
                            !rec.devices.iter().any(|(d, _)| d == dev),
                            "trial {trial}: empty token must remove device"
                        );
                        assert_eq!(rec.devices, before_others);
                    } else {
                        // Exactly one entry has `tok` and it belongs to `dev`
                        let matches: Vec<_> =
                            rec.devices.iter().filter(|(_, w)| w.token == tok).collect();
                        assert_eq!(matches.len(), 1, "trial {trial}: duplicate APNs token");
                        assert_eq!(matches[0].0, dev);
                    }
                }
                1 => {
                    // forget(device, pairing): only removes iff (id == device && w.pairing == pairing)
                    let dev = devices[rng.usize(devices.len())];
                    let pair = pairings[rng.usize(pairings.len())];
                    let should_remove = rec
                        .devices
                        .iter()
                        .any(|(d, w)| d == dev && w.pairing == pair);
                    let changed = rec.forget(dev, pair);
                    assert_eq!(changed, should_remove);
                    assert!(
                        !rec.devices
                            .iter()
                            .any(|(d, w)| d == dev && w.pairing == pair)
                    );
                }
                _ => {
                    // keep_only(subset of pairings)
                    let good: Vec<String> = pairings
                        .iter()
                        .filter(|_| rng.bool())
                        .map(|s| (*s).to_owned())
                        .collect();
                    rec.keep_only(&good);
                    assert!(rec.devices.iter().all(|(_, w)| good.contains(&w.pairing)));
                }
            }

            // Global invariants after EVERY operation:
            // 1) All tokens are non-empty and strictly unique
            // 2) All device_ids are strictly unique
            let mut seen_toks = HashSet::new();
            let mut seen_devs = HashSet::new();
            for (d, w) in &rec.devices {
                assert!(!w.token.is_empty(), "trial {trial}: empty token retained");
                assert!(
                    seen_toks.insert(w.token.as_str()),
                    "trial {trial}: duplicate APNs token {}",
                    w.token
                );
                assert!(
                    seen_devs.insert(d.as_str()),
                    "trial {trial}: duplicate device id {d}"
                );
            }
        }
    }
}

#[test]
fn p27_service_file_newest_per_token_keeps_last_occurrence_in_order() {
    let mut rng = Rng::new(0xA21E_5271);
    let toks = ["aabb", "ccdd", "eeff", "0011"];

    for _trial in 0..100 {
        let len = rng.usize(15);
        let mut raw = Vec::with_capacity(len);
        for idx in 0..len {
            let tok = if rng.usize(6) == 0 {
                ""
            } else {
                toks[rng.usize(toks.len())]
            };
            raw.push(json!({
                "token": tok,
                "env": "production",
                "pairing": format!("p-{idx}"),
                "lang": "en",
            }));
        }
        let sf = ServiceFile::from_json(&json!({
            "id": "host-1",
            "gateway": "relay.test:443",
            "tls": true,
            "devices": raw,
        }));

        // Oracle: keep strictly the last non-empty occurrence per token, in original order
        let mut expected_indices: Vec<usize> = Vec::new();
        for (i, item) in raw.iter().enumerate() {
            let tok = item["token"].as_str().unwrap_or("");
            if tok.is_empty() {
                continue;
            }
            let is_last = raw[i + 1..]
                .iter()
                .all(|later| later["token"].as_str().unwrap_or("") != tok);
            if is_last {
                expected_indices.push(i);
            }
        }
        let got_pairings: Vec<&str> = sf.devices.iter().map(|w| w.pairing.as_str()).collect();
        let exp_pairings: Vec<String> = expected_indices.iter().map(|i| format!("p-{i}")).collect();
        assert_eq!(
            got_pairings,
            exp_pairings.iter().map(String::as_str).collect::<Vec<_>>()
        );
    }
}

#[test]
fn p27_check_act_roundtrip_and_rejection_invariants() {
    let (sec, pubk) = keypair();
    let (wrong_sec, _) = keypair();
    let tokens = vec!["tok-good-1".to_owned(), "tok-good-2".to_owned()];
    let now = 1_700_000_000u64;

    let valid_acts = [
        Act::Permission {
            agent: "ag-1".into(),
            permission: "perm-1".into(),
            allow: true,
        },
        Act::Permission {
            agent: "ag-2".into(),
            permission: "perm-2".into(),
            allow: false,
        },
        Act::Reply {
            agent: "ag-3".into(),
            text: "ship it".into(),
        },
        Act::Mute {
            agent: "ag-4".into(),
        },
        Act::Forget {
            device: "dev-9".into(),
        },
        Act::Activity {
            live: "deadbeef01".into(),
            device: Some("cafebabe".into()),
        },
        Act::Activity {
            live: String::new(),
            device: None,
        },
    ];

    for (idx, act) in valid_acts.iter().enumerate() {
        let tok = &tokens[idx % tokens.len()];
        let plain = serde_json::to_vec(&act_json(tok, now, act)).unwrap();
        let sealed = seal(&pubk, &plain);

        // Valid open within ACT_LIFE
        assert_eq!(
            check_act(&sec, &sealed, &tokens, now),
            Ok((tok.clone(), act.clone()))
        );
        assert_eq!(
            check_act(&sec, &sealed, &tokens, now + ACT_LIFE),
            Ok((tok.clone(), act.clone()))
        );
        // Expired past ACT_LIFE rejected
        assert_eq!(
            check_act(&sec, &sealed, &tokens, now + ACT_LIFE + 1),
            Err("too old")
        );
        assert_eq!(
            check_act(&sec, &sealed, &tokens, now - ACT_LIFE - 1),
            Err("too old")
        );
        // Wrong key rejected
        assert_eq!(
            check_act(&wrong_sec, &sealed, &tokens, now),
            Err("not for this computer")
        );
        // Unknown pairing token rejected
        assert_eq!(
            check_act(&sec, &sealed, &["other-token".to_owned()], now),
            Err("not a paired device")
        );
    }

    // Incomplete / malformed actions rejected
    let invalid_acts = [
        Act::Permission {
            agent: "".into(),
            permission: "p".into(),
            allow: true,
        },
        Act::Reply {
            agent: "a".into(),
            text: "   ".into(),
        },
        Act::Mute { agent: "".into() },
        Act::Forget { device: "".into() },
        Act::Activity {
            live: "not-hex-zz!".into(),
            device: None,
        },
    ];
    for act in &invalid_acts {
        let plain = serde_json::to_vec(&act_json(&tokens[0], now, act)).unwrap();
        let sealed = seal(&pubk, &plain);
        assert_eq!(
            check_act(&sec, &sealed, &tokens, now),
            Err("incomplete action")
        );
    }
}
