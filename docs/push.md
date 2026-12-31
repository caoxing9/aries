# Push notifications

A paired iPhone (and through it an Apple Watch) hears when an agent on the
computer needs its owner: it waits for an approval, asks a question,
finished or failed its turn, or the plan's limit is near. An approval is
answered from the notification; any other can be replied to, or its
conversation muted.

```
Aries service (each space's) ──ws──▶ push gateway (aries-relay /push) ──HTTP/2──▶ APNs ──▶ iPhone ──▶ Watch
        ▲                                   │
        └──────────── act ◀─────────────────┘◀──ws── iPhone (an action pressed, the app not open)
```

- **The service decides and sends**, whether the app is open or not: it
  runs the agents, so it knows at once when one asks or ends
  (`crates/aries-service/src/push.rs`). The shared part (sealing, who
  wants what, the words, the gateway's socket) is `crates/aries-push`.
- **The app keeps who wants them.** A phone registers over the app's
  bridge; the app keeps the record in its data folder (`push.json`) and
  writes each space's share of it into that space's service home
  (`push.json` there, below), at once on a change and every ten seconds.
- The gateway holds the one thing the computer cannot: the APNs signing key
  of the app. It is part of `aries-relay`, on the same port.
- Apple shows a notification's text itself, so the gateway and Apple read
  it. What travels to the gateway is sealed to the gateway's key, so
  nothing else on the way does. "Hide content" (a setting) sends the state
  alone ("Waiting for your approval", "3 agents finished").

## When, and what it says

Worded as Lody's: the title is the conversation ("未命名对话" / "Untitled
conversation" when it has no name); the body's first line is the state,
the project and, for an automation's run, the automation (`需要授权 ·
aries`), the second what it is about. A turn that finished says no state:
its reply says it.

- An approval or a question: at once. `需要授权 · aries⏎npm test`,
  `需要回答 · aries⏎Which branch?`.
- A turn that finished or failed: five seconds after it ended, unless a
  turn of that agent began meanwhile (a follow-up), with the reply's first
  words (Markdown's marks and headings left out, 200 characters at most)
  or the error: `aries⏎All 42 tests pass now.`, `执行失败 · aries⏎exit code 101`.
- A turn the plan's usage limit stopped, which goes on by itself once the
  limit lifts (`continueAt`): not a failure but when it goes on, on the
  Mac's clock: `用量限制 · aries⏎15:00 自动继续` (`Usage limit · aries⏎Continues
  by itself at 15:00`; `12/18 15:00` on another day). Several at once mark
  it `（用量限制）`. Turned off with Questions and errors.
- An automation's run says so: `自动化执行失败 · aries · GitHub PR 值守⏎…`
  (`自动化需要授权`, `自动化需要回答`; its name left out when it is the
  conversation's).
- Nothing at all to say: `打开对话查看详情。`.
- Turns done within the same second are one push ("3 agents finished",
  their names under it; `thread`/`collapse` `finished`).
- Nothing for a turn the user stopped, an agent another started, an
  automation's run that finished as it should (a failed one is said), or
  anything before the service started.
- **A muted conversation** (Mute notifications in its menu, or Mute this
  conversation on a notification; the label `aries.muted`), its subtasks
  with it: only an approval, a question or a failure is told, on the Mac and
  the phone; no finish or usage limit, and it is on the Live Activity only
  while it asks or once it failed.
- **Someone at the Mac:** pushed all the same. The Mac notifies too (for
  any conversation not on screen there), so the phone and the Mac both
  hear of it.
- A plan's limit passing 80% and 95%: the app watches the plans and asks
  the service to push it (`aries.push.usage.request {label, percent, ends}`).
- An integration whose sign-in was lost (its `status` or `use` exits 77): once,
  when a `use` first meets it, until someone signs in again. It goes to the
  devices that hear of failures, and has no actions on it.
- Each kind can be turned off on the phone (Turn finished, Approvals,
  Questions and errors, Plan limits): `events` in its registration.
- A subtask's finished turn is not pushed unless the phone turns
  Subtask finished on (`events.workers`, off by default): one that reports
  to its parent never is, the parent speaking for it; one that waits for
  the owner's review is then. What a subtask asks, and its failure when no
  parent hears of it, are pushed as any conversation's.

## The Live Activity

The Dynamic Island and the Lock Screen show, as Lody's do, what a
computer's agents are doing: the conversations that wait for their owner
(an approval, a question), run, or ended within the hour and are not read
yet, most pressing first (waiting, running, ended; newest first within
each), at most five; with how many there are of each. Not an agent another
started, nor an automation's run unless it waits or failed. Each row: the
agent's mark (`CC`, `CX`…, which the phone draws as its maker's logo,
the letters only for one it has none of), the conversation, its state
(the app icon's mark while it runs), and how long it
has run or waited (a timer the phone counts itself) or how long ago it
ended; one that waits says on what (the command, the question). A tap
opens the conversation (`aries://chat/<agent>?host=<computer id>`).
"Hide content" leaves the titles and commands out.

An approval it shows is answered on it, as Lody's is: **Allow** (after
Face ID, as on a notification) and **Deny** under the first one on the
Lock Screen, and under the most pressing one in the expanded Dynamic
Island (iOS 17+). The buttons run App Intents in the app's process
(`mobile/targets/live-activity/_shared/AnswerIntent.swift`, in both the
widget and the app), which hand the answer to the app's JavaScript; it
sends it as a notification's Allow and Deny are sent (over the session, or
sealed through the gateway), and the Live Activity's next update shows it
answered. One not sent within ten minutes is dropped (the computer would
refuse it).

One per computer (space) on a phone (iOS 17.2+, Settings › Live Activity):

- **Start:** the phone registers the token that starts one
  (`activity.start`); when something begins to run or wait and none shows,
  the service pushes a `start`. Apple wakes the app for the new activity's
  token, which it tells the computer: over the session when connected,
  else as a sealed `activity` action through the gateway. A start whose
  token is never heard of is tried again after ten minutes (the phone ends
  the older one itself: one per computer).
- **Update:** each second the service works out what it shows; when that
  changed (at most every three seconds; at once for a new approval or
  question, which is said aloud with an alert and lights up the Dynamic
  Island), or every five minutes regardless, it pushes an `update`. Each
  says it is stale after fifteen minutes unheard (the Mac off or asleep,
  the service stopped): a stale one counts no time on (the Dynamic Island
  shows the computer unheard instead), and the app ends it when it opens;
  the computer starts a new one when it is back.
- **End:** nothing left running or waiting: an `end` with the last state,
  which stays on the Lock Screen for fifteen minutes. One that has shown
  for seven and a half hours is ended and a new one started (Apple ends
  them at eight). The service stopping (`daemon stop`, SIGTERM at shutdown
  or logout) ends each at once, not when it only restarts.
- The phone registers the one showing now (`activity.live`) with every
  registration: one ended on the phone (swiped away) is no longer updated,
  and a new one can start. The service keeps the tokens in
  `push-activity.json` in its home.

The type is `AriesActivityAttributes` (attributes `{ host }`: the
computer's id at the gateway), its `ContentState`:

```json
{ "waiting": 1, "running": 2, "done": 0, "failed": 0, "limited": 0,
  "rows": [{ "id": "<agent>", "stage": "permission", "label": "需要授权", "title": "修登录页",
             "mark": "CC", "detail": "npm test", "permission": "<its id>", "at": 1796283600 }],
  "icon": "synthwave" }
```

`done` counts all that ended, `failed` how many of them failed (an app
from before it shows but `done`); the phone shows the two apart.
`limited` counts those the usage limit stopped, which go on by themselves
once it lifts (`continueAt`): not among those that ended, shown read or
not until they go on, and no reason alone to start a Live Activity.
`permission` is the approval a `permission` row waits for (empty
otherwise); `stage` is `question`, `permission`, `running`, `failed`, `limited` or `done`; `label`
is it in the phone's language; `at` (Unix seconds) the turn's start, or
its end for one that ended or stopped at the limit; `until`, only on a
`limited` row, when it goes on. The same type is in the widget
(`mobile/targets/live-activity`), the app's module
(`mobile/modules/aries-live-activity`) and `crates/aries-push`
(`activity_state`): change them together.

## The service's `push.json`

Written by the app into each service home that has devices (removed when
none is left), the user's alone (0600):

```json
{ "id": "<this space's id at the gateway>", "gateway": "host:port", "tls": false,
  "devices": [{ "token": "…", "env": "production", "lang": "zh", "hide": false,
                "pairing": "<token>", "space": null,
                "events": { "finished": true, "permission": true, "attention": true, "usage": true, "workers": false },
                "activity": { "start": "<push-to-start token, hex>", "live": "<the one showing, hex>" } }],
  "secret": "<the bridge's secret key, base64>", "tokens": ["<pairing tokens good now>"] }
```

The first space's id is the computer's (`push.json` in the app's data
folder); another space's is that id, `-` and a hash of its home, so each
service has a socket of its own at the gateway. A phone is told the id of
the space it registered for (`aries_push_info`). The service keeps the
gateways' keys as it first saw them in `push-gateways.json`.

A device that forgot the computer (`forget`, below) comes off the
service's list at once and is written to `push-forgotten.json` in its
home; the app takes it off its record, revokes its own pairing, and
clears the file.

## Sealing

A sealed value is `base64(ephemeral public key (32) ‖ nonce (24) ‖ box)`:
NaCl `crypto_box` (X25519, XSalsa20-Poly1305) from a keypair made for the
one message to the receiver's public key.

- To the gateway: its public key, which it says first on every socket
  (`hello`). A computer keeps the key it first saw for a gateway and
  refuses another.
- To the computer (an action): the bridge's public key, which the pairing
  link gave the device. The sealed JSON carries the device's pairing
  token, which is what the computer checks: the key alone lets anyone
  seal, the token says who did.

## Gateway: `GET /push` (WebSocket), JSON text frames

Query: `id=<computer id>` — the computer's socket (one per id; a newer one
replaces it) — or `to=<computer id>` — a device's socket, to send actions.
The computer id is random, 16+ characters of `[A-Za-z0-9_-]`.

Gateway → every socket, first:

```json
{ "type": "hello", "key": "<base64 of the gateway's 32-byte public key>", "apns": true }
```

`apns` is false when the gateway has no APNs key: it then answers every
push with `"reason": "NotConfigured"`.

Computer → gateway:

```json
{ "type": "push", "ref": 7, "sealed": "<sealed JSON, below>" }
{ "type": "ping" }
```

```json
{
  "token": "<APNs device token, hex>",
  "env": "production" | "development",
  "app": "<the app's bundle id, its APNs topic; optional>",
  "title": "修登录页",
  "body": "需要授权 · aries\nnpm test",
  "category": "PERMISSION" | "FINISHED" | "ATTENTION" | "USAGE" | "AGENTS",
  "thread": "<agent id, groups them>",
  "collapse": "<replaces an earlier one with the same id, optional>",
  "data": { "...": "the app's own fields, copied into the payload under `aries`" }
}
```

A Live Activity's push, sealed the same way, has `activity` instead of
the notification's fields (`token` is the push-to-start token for a
`start`, the activity's own token else):

```json
{
  "token": "<hex>", "env": "production",
  "activity": {
    "event": "start" | "update" | "end",
    "state": { "...": "the ContentState" },
    "type": "AriesActivityAttributes", "attributes": { "host": "<computer id>" },
    "alert": { "title": "…", "body": "…" },
    "stale": 1796285400, "dismissal": 1796284500
  }
}
```

`app` is the bundle id the device registered with: the iPhone app moved
from `dev.sophon.app` to `dev.aries.app`, and builds of both are out. It
must be the gateway's topic or one of its others (`APNS_TOPICS`), else the
push is answered `BadTopic`; without it (an older computer, an older app)
the push goes to the gateway's own topic.

`type` and `attributes` are a start's (and needed by it), and so is
`alert` (Apple asks a start to say something); `dismissal` an end's.

Gateway → computer: `{ "type": "pushed", "ref": 7, "ok": true }` or
`{ ..., "ok": false, "reason": "BadDeviceToken" }` (APNs' reason, or
`NotConfigured`, `BadRequest`, `BadTopic`, `RateLimited`, `Unreachable`); `{ "type": "pong" }`.

The APNs request: `POST https://api.push.apple.com/3/device/<token>`
(`api.sandbox.push.apple.com` for `development`), `apns-topic: <app>` (or the gateway's own),
`apns-push-type: alert`, `apns-priority: 10`, `apns-collapse-id` when given,
`authorization: bearer <ES256 JWT: iss team id, iat, kid key id>` (kept for
50 minutes), body:

```json
{ "aps": { "alert": { "title": "…", "body": "…" }, "sound": "default",
           "category": "…", "thread-id": "…", "interruption-level": "time-sensitive" },
  "aries": { "…": "…" } }
```

`interruption-level` is `time-sensitive` for `PERMISSION` only.

A Live Activity's: `apns-topic: <app>.push-type.liveactivity`,
`apns-push-type: liveactivity`, `apns-priority: 10` for a start, an end or
one said aloud and `5` for a mere update (Apple keeps a budget of the
others), body:

```json
{ "aps": { "timestamp": 1796283600, "event": "update", "content-state": { "…": "…" },
           "attributes-type": "AriesActivityAttributes", "attributes": { "host": "…" },
           "alert": { "title": "…", "body": "…" }, "stale-date": 1796285400, "dismissal-date": 1796284500 } }
```

`timestamp` is the gateway's clock.

Device → gateway (`to=`): `{ "type": "act", "ref": 1, "sealed": "<sealed to the computer>" }`.
The gateway passes it to the computer's socket as
`{ "type": "act", "from": <socket number>, "ref": 1, "sealed": "…" }`; the
computer answers `{ "type": "acted", "from": <socket number>, "ref": 1, "ok": true }`,
which the gateway passes back without `from`. No computer socket:
`{ "type": "acted", "ref": 1, "ok": false, "reason": "Offline" }`.

Limits: a frame is at most 16 KB; a socket sends at most 60 pushes a
minute; one device token receives at most 30 a minute.

Configuration (environment): `APNS_KEY_FILE` (the `.p8`), `APNS_KEY_ID`,
`APNS_TEAM_ID`, `APNS_TOPIC` (default `dev.sophon.app`), `APNS_TOPICS` (the
other bundle ids a push may name, comma separated; default `dev.aries.app`), `RELAY_STATE_DIR`
(default `/var/lib/aries-relay`: the gateway's own key, `push.key`, made
on the first start).

## Computer and device

Over the bridge (already encrypted), after the device authenticated:

- Device → computer: `{ "type": "aries_push_register", "device": "<its own id>", "token": "<hex>", "env": "production", "app": "dev.aries.app", "lang": "zh", "icon": "synthwave", "hide": false, "events": { "finished": true, "permission": true, "attention": true, "usage": true, "workers": false }, "activity": { "start": "<hex>", "live": "<hex>" } }`
  (no `app`, an older app: the gateway's own topic; no `events`, an older app: all of them but `workers`; no `activity`, or empty
  tokens: no Live Activity; `icon`, the Home Screen icon's id, whose
  colours the Live Activity's mark is drawn in: none, the default's)
  (an empty token: it no longer wants any).
- Computer → device: `{ "type": "aries_push_info", "gateway": "host:port", "id": "<computer id>" }`,
  which the device keeps to send actions.

An action, sealed to the computer:

```json
{ "token": "<the device's pairing token>", "at": 1794450000,
  "kind": "permission", "agent": "<id>", "permission": "<id>", "allow": true }
{ "token": "…", "at": 1794450000, "kind": "reply", "agent": "<id>", "text": "run the tests" }
{ "token": "…", "at": 1794450000, "kind": "mute", "agent": "<id>" }
{ "token": "…", "at": 1794450000, "kind": "forget", "device": "<the id it registered with>" }
{ "token": "…", "at": 1794450000, "kind": "activity", "live": "<its Live Activity's token, hex; empty: it ended>" }
```

`at` (seconds) older than ten minutes is refused.

`forget` is sent when the phone forgets the computer: the computer takes
that device off the push list (only when it registered with the same
pairing token) and revokes the pairing when the token was the device's
own (not the QR's or a space's). Until the computer answers `ok` (or
refuses the token: already revoked), the phone keeps it as forgotten,
sends `forget` again at each launch and when one of its notifications
arrives, and does not show those notifications while the app is open.
Revoking a device on the computer (Remove, Unpair all) also takes it off
the push list at once.

The notification's `aries` data: `{ "host": "<computer id>", "agent": "<id>", "permission": "<id>" }`.
