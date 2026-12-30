# Orchestration V2: Architecture & UX Contract

This document defines the unified cross-layer contract for Aries multi-agent orchestration across `aries-service` (Rust), `packages/core`, `desktop`, and `mobile`.

## North Star

> The primary conversation is the single human narrative axis; multi-agent orchestration is an execution capability inside a human turn. Sub-agents remain discoverable after completion by default (`showCompletedSubtasks: true`) so users can always inspect what ran, while users who prefer a minimal live-only workspace can opt in to auto-hiding settled sub-agents once finished. Completed orchestration work in the timeline still settles into phased, drill-down summaries.

## Saved agent roles

In the desktop app, open **Settings → Roles → Add role**. Choose a provider account, a model, a thinking level if supported, and the provider’s permission mode. Give the role a name such as `reviewer` and optionally add an icon, a description and instructions. Type `@reviewer` followed by a task in a new conversation or an existing chat, or select the role in `/delegate`. Names are case-insensitive and cannot overlap a provider ID or label.

A role in `orchestration.roles` stores an `id`, a unique mention `name`, a `provider` account ID and optional `model`, `modeId`, `thinkingOptionId`, `icon`, `description` and `instructions`. The list starts empty. Accounts keep their own credentials and MCP settings.

Clients use `agentRoleId` in the new conversation's agent config or in `agent.worker.mention.request` and `agent.worker.spawn.request`. The CLI and MCP accept the name as a target, for example `aries delegate --to @reviewer "Check the migration"`. Provider snapshots and target listings omit the instructions. The service resolves the role on creation, pins the account and copies the instructions into the session. Editing or deleting a role only affects future selections. The service checks that the account is enabled and its CLI is available before creating a worktree. If the account is unavailable, the request fails without switching accounts.

The selected provider handles approvals as in a regular conversation. Working in a worktree does not grant additional permissions. Agent-initiated requests respect the parent permission ceiling and account routing policy. A direct mention from a conversation in plan or read-only mode uses the target provider’s read-only mode. Explicit read-only reviews and side chats keep their existing restrictions.

## 0. Execution Contract

Every supervised agent now carries an `execution` object with schema version `1`.
It is the canonical projection for task intent, execution profile, lifecycle phase,
attempt counters, and the latest recovery reason.

```json
{
  "version": 1,
  "intent": "review",
  "profile": "read_only",
  "phase": "recovering",
  "attempt": 1,
  "recoveryAttempts": 1,
  "recoveryLimit": 1,
  "reason": "policy_denied",
  "detail": "permission check failed ..."
}
```

The service owns transitions through `orchestration::execution`. `lineage.outcome`
and `lineage.interruptedReason` remain compatibility projections for existing
clients and worktree tooling. New code reads `execution.phase` and
`execution.detail` first.

For supervised workers the service also emits a `workerState` projection. It
contains the interruption code, deliverable owner, apply actionability, and
capabilities relevant to the current phase. Clients consume this projection
before applying legacy lineage fallbacks.

The lifecycle is explicit. A worker moves through `planned`, `starting`,
`running`, `waiting`, `recovering`, and one terminal phase. A read-only review
or side task receives one bounded continuation after a policy denial. The
continuation carries a new orchestration turn and an instruction to use allowed
read/search capabilities. Tool failures, provider failures, quota events, and
user cancellations follow their own terminal paths.

Provider adapters remain responsible for translating an execution profile into
native sandbox and approval settings. The orchestration layer owns intent,
phase transitions, recovery budgets, and parent delivery. The desktop and
mobile clients consume the same execution projection, while legacy fields are
kept during the migration window.

All pending cross-conversation deliveries now use `State::inbox`. Worker
deliveries carry the default worker kind, and peer replies carry `kind: "peer"`.
The service migrates legacy `peerInbox` entries during startup and then uses the
same persistence, pause, restart, and retry path for both delivery types.
Peer return routing is stored in the execution contract as `returnRoute` and
legacy `peerReturn` records are migrated at startup. The route remains host-only
and is removed from client projections.

Settlement metadata is durable before an asynchronous diff or artifact scan
starts. An in-memory in-flight guard prevents the periodic reconciler from
replaying a live scan, and the settling marker is cleared in the same persisted
transition that enqueues the parent delivery. Inbox entries are deduplicated by
worker and execution attempt, including restart replay of failed workers.

Ownership handoff is also persisted through the execution contract. When a
parent is canceled, archived, times out, or trips its circuit breaker, affected
agent-managed descendants move to user ownership with a handoff reason. The
legacy `lineage.managedBy` field is updated from the same transition.

---

## 1. Backend Protocol & Honest Lifecycle (`crates/aries-service`)

### 1.1 Ownership (`lineage.managedBy`)
Every supervised worker records who owns its output:
- `managedBy: "agent"` — spawned programmatically via `aries_orch` MCP or `aries delegate` with an `ARIES_AGENT_TOKEN`. Its isolated worktree is scaffolding owned by the lead agent. It does **not** surface human "Apply" badges or global "Ready to apply" attention alerts while the lead agent manages it (unless explicitly handed off or stranded after an error/stop with unmerged changes).
- `managedBy: "user"` — manual actions such as `/delegate`, `/review-with`, **Review changes**, and `/btw` stay user-owned. Any worktree or artifact deliverables surface directly to the user for review and Apply.
- In an existing chat a leading `@provider[:model]` uses `agent.worker.mention.request` (human request, **no agent token**). It pins the named account without switching the lead or falling back to another account. The service marks `lineage.userMention`, enforces read-only for review and requires a compatible isolated mode within the lead’s permission ceiling for edits. It returns the task and result to the lead as an automated delivery, not a new human instruction.
- For edits, only a lead with orchestration enabled, usable credentials, permission and a working notification path can own verification and integration (`managedBy: "agent"`). Otherwise the user owns the result. No automatic Apply. Unconsumed changes are available to the user when the lead finishes, stops, fails, trips its circuit breaker or is no longer available.
- An older service rejecting the mention RPC leaves the draft and attachments intact for retry after an update. A queued mention must be sent directly or after the current turn. In a new chat the first mention selects the model. Start the chat before naming multiple models with attachments or on mobile.

### 1.2 Agent-Side Closure (`apply` & `cleanup`)
Lead agents get closure actions via both `aries_orch` MCP and `aries worker` CLI. The MCP schema budget of **< 850 bytes** is a repository constraint, not a provider limit. The service owns provider/model discovery, so `targets` returns the current catalog and `delegate` without `to` automatically chooses a ready different-family provider. Agents should never write scripts to inspect provider configuration. Use `route` to preview a route. Delegation accepts a `context` string (`clean`, `brief`, `diff`), `path` (a file or `board:<id>`) and `notifyParent`. Manual-only accounts require explicit user selection and are excluded from automatic routing and fallbacks.
- `aries_orch` `action: "apply"` / `aries worker apply <id> [--remove-worktree] [--path <rel>...] [--overwrite] [--json]`
- `aries_orch` `action: "cleanup"` / `aries worker cleanup <id> [--force] [--json]`
- Token authorization verifies the caller is in the same orchestration tree and is not an ancestor-violating child (children cannot apply/cleanup ancestors or unrelated workers).

### 1.3 Objective Git Reconciliation (`lineage.settledReason`)
UI never trusts a static `appliedAt` flag alone.
- When `agent.worker.apply.request` completes fully: sets `lineage.appliedAt` and `lineage.settledReason = "applied"`.
- When a worktree has zero diff (`diffStat` empty) on completion, or when `reconcile_worker_worktree` / `agent.worker.reconcile.request` / `agent.worker.list.request` observes that a worker's worktree changes are already present in its parent repo's `HEAD`/working tree (reverse-apply check or empty diff): sets `lineage.settledAt` and `lineage.settledReason = "merged"` (or `"empty"`), clearing stale "Apply" affordances everywhere.
- `agent.worker.cleanup_settled.request` allows one-click cleanup of all settled/completed worktrees under a parent conversation.

### 1.4 Honest Terminal Status (`interrupted`)
- When a worker finishes with `Outcome::Completed` **and** an empty assistant reply **and** its last tool calls had permission/policy denials (or zero text output after a failed tool call), the worker records `lineage.outcome = "interrupted"` (and `status = "interrupted"` in its delivery payload + `attentionReason = "interrupted"`) instead of falsely reporting `"completed"`.
- Provider adapters emit a structured `Event::PolicyDenied` timeline item. The service uses it as the primary interruption signal and keeps the older provider-error text classifier only for timelines written by older service versions.
- Read-only shell policy (`provider/policy.rs`): allow `echo`, safe read-only `sed -n '/pattern/...'` regex address ranges, and literal variable dataflow for inspection pipelines. The parser still rejects command substitutions, unknown variables, `-i`, `-f`, `w`, `W`, `e`, and write/exec flags.
- Read-only variable dataflow accepts only standalone literal assignments. It rejects rebinding, variable command names, variable redirect targets, and assignments mixed with a command or pipeline. A structured policy denial followed by an assistant answer in the same turn is treated as a completed turn.
- Clean up temporary `<home>/review-diffs/<worker_id>.diff` automatically when a read-only reviewer finishes its turn (kept only if a follow-up turn is actively running).

### 1.5 Read-Receipt Deduplication (Lody-style)
- When a parent agent calls `agent.worker.read.request` or `agent.worker.apply.request` on an idle child worker whose completion is still waiting in the parent's `inbox`, that pending delivery is marked consumed and removed from the inbox so the parent is not redundantly woken up with duplicate results.

### 1.6 Structured Delivery Metadata
- `host::send_turn` accepts optional `orchestration` metadata persisted on the timeline `user_message` item (`source: "orchestration"`, `orchestration: { workers: [{ workerId, label, provider, model, role, status, group, isolation, diffStat, error }] }`).
- Clients consume structured `orchestration.workers` directly instead of regex-parsing `Worker result: label (provider, status)` or dumping raw `Coalesced results from N workers` English strings. Each worker entry may include `execution` and `workerState`, so historical delivery status is stable even when the worker later runs another turn. Legacy timeline items without `orchestration` metadata fall back to a fixed, non-greedy tail parser.

---

## 2. Core Narrative & Grouping Engine (`packages/core`)

### 2.1 Single Human Turn Boundary (`fold.ts`)
- Only genuine human messages (`item.kind === 'user' && item.source !== 'orchestration'`) open a new top-level turn.
- All `source === 'orchestration'` callbacks, intermediate tool calls, and short interim lead-agent status narrations triggered between one human prompt and the next belong to the **same human turn**.
- While a turn is running (or waiting on child workers), intermediate activity renders cleanly inside the turn; once settled, intermediate orchestration callbacks and short interim narrations (`looksLikeInterimNarration`) fold into a single collapsible **Orchestration Run** summary above the final assistant response, leaving the main conversation readable in $O(1)$:
  **Human Prompt → Collapsible Phased Orchestration Run → Final Synthesis Answer**.

### 2.2 Phased Grouping & Honest Helpers (`model.ts`, `attention.ts`)
- `isWorkerActionableForApply(worker)`: `true` only when:
  - `!isRunning(worker)`
  - `!worker.lineage?.appliedAt && !worker.lineage?.settledAt && !worker.lineage?.worktreeRemoved`
  - `worker.lineage?.managedBy !== 'agent'` (or the parent stopped/errored, or a user mention has unconsumed output as in §1.1)
  - has non-empty diff (worktree) or artifacts (isolated-dir)
- `groupWorkersByPhase(workers)`: groups workers into chronological phases/waves by `wakeGroupId` (with ungrouped workers clustered cleanly into coherent waves), returning phase label, active/done/interrupted/failed counts, and duration.
- `formatModelDisplay`: strips internal routing prefixes (e.g. `teable-ai-gateway/`).

---

## 3. Desktop Surface Architecture (`desktop`)

Exactly 3 orthogonal surfaces — no duplicate flat worker lists:
1. **Left Sidebar (`Sidebar.tsx`, `SidebarWorkers.tsx`) — Pure Navigation + Sub-agent Tree**
   - Default (`sidebar-tree`): expands each parent's tree with active/waiting/actionable sub-agents followed by settled sub-agents ordered by the user's **Sub-agent order** setting (`subtaskSortOrder`: `'asc'` default / `'desc'`). When a parent exceeds the configurable **Sidebar max visible** limit (`sidebarTreeMaxVisible`: numeric `1–15`, default `5`), the tree viewport caps cleanly and scrolls smoothly inline with hidden scrollbars and subtle edge fades. Turning off **Show completed sub-agents** (under Settings › **Multi-agent**) returns the tree to live/waiting/actionable items only so finished sub-agents auto-hide.
   - Inline mode (`inline`): subagents never occupy sidebar rows; parent row carries live running/waiting indicator.
   - Unified preset naming (`@aries/core/subagents`): every child agent under a parent receives a stable 1-based chronological sequence number and formats via the selected built-in `subtaskNameFormat` preset (Settings › **Multi-agent** › **Sub-agent naming**, default `#{n} {role} · {title}`), shared across Sidebar Tree, Inline bar, Summary card, Explorer panel, Timeline rows, and Mobile.
2. **Main Timeline (`Timeline.tsx`, `Tracks.tsx`) — Narrative + Composer Sub-agent Pill**
   - Removes full-width grey delivery boxes and raw English `Coalesced results` text.
   - Orchestration runs render as compact single-line clickable rows (`32px`, provider mark, full clean title, honest status including `Interrupted`, click opens side-by-side `WorkersPanel`), updating in-place and collapsing cleanly with interim narrations once the turn settles.
   - Above composer: replaces the flat duplicate `Workers` tab in `WorkTracks` with a single compact **Sub-agent Pill** (`Live activity` while running, `Sub-agents · N` once settled) expanding into a scrollable roster capable of tracking 20+ concurrent or historical sub-agents. By default (`showCompletedSubtasks: true`), completed sub-agents stay accessible in the pill after finishing; turning the setting off hides the pill once all sub-agents settle.
3. **Summary Card + Side-by-Side Detail (`SessionInspector.tsx`, `WorkersPanel.tsx`, `WorkerView.tsx`)**
   - `SessionInspector` ("摘要"): top section shows only live / waiting / genuinely actionable user-owned deliverables; historical collaboration is grouped by **Phase** and capped at **6 rows** with "Show more", plus a one-click **"Clean up settled worktrees"** action.
   - `WorkersPanel` + `WorkerView`: sibling tab strip scopes to the active worker's wave/phase rather than cramming all historical workers; completed/read-only subagents show a sleek **32px bottom status bar** (`model · status · elapsed · Ask follow-up · Esc`) instead of a heavy composer box.

---

## 4. Mobile Alignment (`mobile`)

- Consumes the updated `packages/core` `foldAs`, `isWorkerActionableForApply`, `groupWorkersByPhase`, and `globalAttentionSummary`.
- Notification bell and `DecisionsScreen` never false-alarm on `agent`-managed or `settled` worktrees.
- `CollabOverviewSheet` surfaces honest `Interrupted` status and caps live timeline subscriptions to the top 6 active/recent workers; `CollabHeaderBar` honors the same `showCompletedSubtasks` setting (default `true`, keeping `Sub-agents · N` visible after completion unless the user turns it off to auto-hide completed sub-agents); chat `Rows.tsx` renders structured compact orchestration deliveries (resolving `workerId` directly when present) and collapsible sent notes/quotes instead of raw English text.
