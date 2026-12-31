use super::{Call, Failure, PATIENCE, attempt, call, plugged};
use crate::host::{Host, Shared};
use aries_push::Kind;
use chrono::{DateTime, TimeDelta, Utc};
use serde_json::{Value, json};
use std::{
    collections::HashSet,
    time::{Duration, Instant},
};

const FIRST_PAUSE: Duration = Duration::from_secs(60);
const LONGEST_PAUSE: Duration = Duration::from_secs(300);
const KEPT_FOR: TimeDelta = TimeDelta::days(7);

pub(crate) struct Outbox {
    sending: bool,
    pause: Duration,
    next: Option<Instant>,
}

impl Default for Outbox {
    fn default() -> Self {
        Self {
            sending: false,
            pause: FIRST_PAUSE,
            next: Some(Instant::now()),
        }
    }
}

impl Outbox {
    pub(crate) fn send_soon(&mut self) {
        self.pause = FIRST_PAUSE;
        self.next = Some(Instant::now());
    }

    fn try_after_pause(&mut self, now: Instant) {
        let next = now + self.pause;
        self.next = Some(self.next.map_or(next, |sooner| sooner.min(next)));
    }

    fn begin(&mut self, now: Instant) -> bool {
        if self.sending || self.next.is_none_or(|next| next > now) {
            return false;
        }
        self.sending = true;
        self.next = None;
        true
    }

    fn end(&mut self, still_waiting: bool, now: Instant) {
        self.sending = false;
        if still_waiting {
            self.try_after_pause(now);
            self.pause = (self.pause * 2).min(LONGEST_PAUSE);
        } else {
            self.pause = FIRST_PAUSE;
        }
    }
}

#[derive(Clone)]
pub(super) struct Letter {
    pub schedule: String,
    pub run: String,
    pub index: usize,
}

pub(super) enum Delivery {
    Sent,
    Waiting(String),
    Failed(String),
}

impl Delivery {
    pub(super) fn of(outcome: &Result<String, Failure>) -> Self {
        match outcome {
            Ok(_) => Self::Sent,
            Err(failure) if crate::plugin::never_sent(failure.code) => {
                Self::Waiting(failure.last_words.clone())
            }
            Err(failure) => Self::Failed(failure.said.clone()),
        }
    }
}

pub(super) fn note(host: &mut Host, letter: &Letter, delivery: &Delivery) -> Result<(), String> {
    let Some(reply) = host
        .state
        .runs
        .get_mut(&letter.schedule)
        .and_then(|runs| runs.iter_mut().find(|run| run["id"] == letter.run.as_str()))
        .and_then(|run| run["replies"].get_mut(letter.index))
        .and_then(Value::as_object_mut)
    else {
        return Ok(());
    };
    let was_waiting = reply.remove("waiting").is_some();
    match delivery {
        Delivery::Sent if !was_waiting => return Ok(()),
        Delivery::Sent => {}
        Delivery::Waiting(why) => {
            reply.insert("waiting".to_owned(), json!(why));
            host.outbox.try_after_pause(Instant::now());
        }
        Delivery::Failed(why) => {
            reply.insert("failed".to_owned(), json!(why));
        }
    }
    host.persist().map_err(|error| error.to_string())
}

pub(crate) fn send_waiting(shared: &Shared) {
    if !shared.borrow_mut().outbox.begin(Instant::now()) {
        return;
    }
    let shared = shared.clone();
    tokio::task::spawn_local(async move {
        let still_waiting = send_each(&shared).await;
        shared
            .borrow_mut()
            .outbox
            .end(still_waiting, Instant::now());
    });
}

fn waiting(host: &Host) -> Vec<Letter> {
    let mut letters: Vec<(String, Letter)> = Vec::new();
    for (schedule, runs) in &host.state.runs {
        for run in runs {
            for (index, reply) in run["replies"].as_array().into_iter().flatten().enumerate() {
                if reply["waiting"].is_string() {
                    letters.push((
                        reply["at"].as_str().unwrap_or_default().to_owned(),
                        Letter {
                            schedule: schedule.clone(),
                            run: run["id"].as_str().unwrap_or_default().to_owned(),
                            index,
                        },
                    ));
                }
            }
        }
    }
    letters.sort_by(|(one, _), (other, _)| one.cmp(other));
    letters.into_iter().map(|(_, letter)| letter).collect()
}

enum Attempt {
    Gone,
    TooOld(String),
    NobodyToSendIt,
    Ready(Call),
}

fn prepared(host: &Host, letter: &Letter, now: DateTime<Utc>) -> Attempt {
    let Some(run) = host
        .state
        .runs
        .get(&letter.schedule)
        .and_then(|runs| runs.iter().find(|run| run["id"] == letter.run.as_str()))
    else {
        return Attempt::Gone;
    };
    let reply = &run["replies"][letter.index];
    let Some(why) = reply["waiting"].as_str() else {
        return Attempt::Gone;
    };
    if reply["at"]
        .as_str()
        .and_then(|at| DateTime::parse_from_rfc3339(at).ok())
        .is_none_or(|at| now.signed_duration_since(at) > KEPT_FOR)
    {
        return Attempt::TooOld(why.to_owned());
    }
    host.state
        .schedules
        .get(&letter.schedule)
        .and_then(|schedule| {
            call(
                &plugged(&host.home, schedule),
                run,
                reply["action"].as_str()?,
                reply["text"].as_str()?,
            )
        })
        .map_or(Attempt::NobodyToSendIt, Attempt::Ready)
}

async fn send_each(shared: &Shared) -> bool {
    let letters = waiting(&shared.borrow());
    let mut held: HashSet<String> = HashSet::new();
    for letter in letters {
        if held.contains(&letter.schedule) {
            continue;
        }
        let attempted = prepared(&shared.borrow(), &letter, Utc::now());
        let delivery = match attempted {
            Attempt::Gone => continue,
            Attempt::TooOld(why) => Delivery::Failed(why),
            Attempt::NobodyToSendIt => {
                held.insert(letter.schedule);
                continue;
            }
            Attempt::Ready((command, cwd, env)) => {
                Delivery::of(&attempt(command, cwd, env, PATIENCE).await)
            }
        };
        let mut host = shared.borrow_mut();
        if let Err(error) = note(&mut host, &letter, &delivery) {
            eprintln!("An automation's reply was not noted: {error}");
        }
        match delivery {
            Delivery::Sent => {}
            Delivery::Waiting(_) => {
                held.insert(letter.schedule);
            }
            Delivery::Failed(why) => say_it_failed(&mut host, &letter, why),
        }
    }
    !held.is_empty()
}

fn say_it_failed(host: &mut Host, letter: &Letter, why: String) {
    let note = host
        .state
        .runs
        .get(&letter.schedule)
        .and_then(|runs| runs.iter().find(|run| run["id"] == letter.run.as_str()))
        .and_then(|run| run["agentId"].as_str())
        .and_then(|agent| crate::push::note_of(&host.state, agent, Kind::Failed, why, None));
    if let Some(note) = note {
        host.push.note(note);
    }
}

#[cfg(test)]
mod tests;
