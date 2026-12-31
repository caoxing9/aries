# Orchestration V2: Architecture & UX Contract

This document defines the unified cross-layer contract for Aries multi-agent orchestration across `aries-service` (Rust), `packages/core`, `desktop`, and `mobile`.

## North Star

> The primary conversation is the single human narrative axis; multi-agent orchestration is an execution capability inside a human turn. Sub-agents remain discoverable after completion by default (`showCompletedSubtasks: true`) so users can always inspect what ran, while users who prefer a minimal live-only workspace can opt in to auto-hiding settled sub-agents once finished. Completed orchestration work in the timeline still settles into phased, drill-down summaries.

## Saved agent roles

In **Settings → Roles**, choose an existing provider account, model, thinking level and permission mode. Add a name and optional icon, description and instructions. Type `@reviewer` followed by a task in a new or existing conversation, choose a role in `/delegate`, or run `aries delegate --to @reviewer "Check the migration"`. Names are case-insensitive and cannot overlap a provider ID or label.

On first use the service seeds `orchestration.roles` with four editable presets. An existing list, including `[]`, is authoritative. Removing the last role leaves direct provider and model selection available. **Restore default roles** adds missing presets without replacing existing IDs, names or shortcut bindings. It skips names already used by accounts.

| Preset | Workspace | Context | Shortcut |
| --- | --- | --- | --- |
| worker | Isolated | Conversation brief | |
| reviewer | Shared | Git diff | /review |
| side | Shared | Fork or summary | /btw |
| compare | Shared | Conversation brief | |

The last three presets start with the chosen provider’s read-only mode. Rename any preset or change its permissions independently. A shortcut belongs to at most one role. Assigning it to a different role transfers the binding. Removing its role leaves the shortcut unassigned until the user chooses another one. Review and side chat preferences from older settings supply the initial accounts and models when available.

Each role has an `id`, a unique mention `name` and a `provider` account ID. The optional provider settings are `model`, `modeId` and `thinkingOptionId`. Accounts retain their own credentials and MCP settings. A role can specify a `workspace` and `context` for delegated tasks. Unset options follow the calling operation. When neither the role nor the caller chooses a workspace, a read-only role uses the parent directory with read-only enforcement. A writable role gets an isolated workspace. Explicit isolation keeps a separate directory and the provider’s native permission mode. Context can be `clean`, `brief`, `diff` or `fork`. A fork uses a parent session in the same account and directory when possible. Other providers or directories receive a summary. Directly attached files and messages stay attached. Starting a root conversation uses the role’s account, model, mode, thinking and instructions.

In an existing conversation, a saved `@role` references a collaborator. The desktop and mobile clients send the original text to the lead with `roleMentions` containing each referenced role's ID and name. The service validates these references and annotates only the lead's input. Questions about a role stay in the conversation. For a request such as "ask @reviewer to check it", the lead can include the relevant PR, scope and acceptance criteria when delegating. A leading list that mixes roles and providers goes to the lead as one message. In a new conversation the first leading target still selects the starting agent.

Each delegation chooses its own result delivery. The default (`notifyParent: true`) returns the result to the lead for verification and synthesis. For an independent task, select **Sub-agent only** in `/delegate`, pass `notifyParent: false` to `orch_delegate`, or use `aries delegate --no-notify`. Its result stays available in the worker. The service ignores legacy role-level delivery settings. Changing a role leaves in-flight tasks unchanged. Use `/delegate` for direct dispatch of a prepared task.

The desktop side chat and review shortcuts open independent tasks by default, including for older clients that omit the delivery setting. Using the same saved role from the lead or the delegate dialog still defaults to returning the result.

For a follow-up, `orch_send` accepts `notifyParent` and `aries worker send` accepts `--notify` or `--no-notify`. A queued task changes the delivery setting only when it starts. The lead waits for queued tasks that will return a result, even while the worker runs an independent task. Steering an active turn keeps that turn’s delivery. Asking for a different delivery while steering queues a new turn.

When automatic collaboration is unavailable in the current conversation or an account is reserved for manual use, a role mention still reaches the lead. The lead can prepare a contextual task for the user to send via the desktop delegate dialog. A role mention grants no additional permissions.

Clients pass `agentRoleId` on creation or delegation and `roleShortcut` when invoking a bound action. The service verifies the account and binding before checkout. It copies the role’s instructions into the new session, so changing or deleting a role affects future selections. Provider snapshots and target listings omit instructions. The service refuses unavailable accounts without substitution.

`aries delegate --to @reviewer "Check the migration"` and MCP `to: "@reviewer"` select the complete saved role. The older CLI `--role NAME` and MCP `role` options select execution defaults for an independently chosen target. They do not transfer a different account’s model, thinking level or instructions. Use explicit isolation for an ad hoc read-only request. The Review changes button always follows its assigned role. The desktop composer offers the role shortcut for `/review` only after loading the provider commands and confirming no native command takes precedence. The phone passes `/review` through to the provider.

Providers handle native approvals. A worktree grants no extra authority. An explicit read-only request stays read-only. Automatic delegation respects the parent permission ceiling and manual-only accounts. A direct mention from a planning or read-only conversation uses the target provider’s read-only mode. The stored lineage origin describes the UI action. Permissions come from the selected mode and isolation.

**Settings → Multi-agent** controls automatic delegation. The global `orchestration.maxDepth` defaults to 4, `maxWorkersPerGroup` to 4 and `maxConsecutiveFailures` to 3. Depth accepts 1–255. The other two limits accept positive integers through 2,147,483,647. Automation-specific restrictions can lower the effective limits. Peer delivery has its own `peerMessageLimit`.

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
- In an existing chat a leading `@provider[:model]` uses `agent.worker.mention.request` (human request, **no agent token**). It pins the named account without switching the lead or falling back to another account. The service marks `lineage.userMention` and uses the selected permission mode. A planning or read-only parent caps mentions at read-only. The wording of the task does not change the mode. A leading list containing a saved role follows the conversation path described above.
- For edits, only a lead with orchestration enabled, usable credentials, permission and a working notification path can own verification and integration (`managedBy: "agent"`). Otherwise the user owns the result. No automatic Apply. Unconsumed changes are available to the user when the lead finishes, stops, fails, trips its circuit breaker or is no longer available.
- An older service rejecting the mention RPC leaves the draft and attachments intact for retry after an update. A direct provider mention must be sent immediately or after the current turn. Messages for the lead can be queued. In a new chat the first mention selects the model. Start the chat before naming multiple models with attachments or on mobile.

### 1.2 Agent-Side Closure (`apply` & `cleanup`)
Lead agents get closure actions via both `aries_orch` MCP (`orch_*` tools) and `aries worker` CLI. Each MCP tool schema stays strictly under **< 850 bytes** so ACP hosts accept every tool cleanly without multiplexing unrelated operations through an untyped `action` field. The service owns provider/model discovery, so `orch_targets` returns the current catalog and `orch_delegate` without `to` automatically chooses a ready different-family provider. Agents should never write scripts to inspect provider configuration. Use `orch_route` to preview a route. Delegation accepts a `context` string (`clean`, `brief`, `diff`, `attach`), `path` (a file or `board:<id>`) and `notifyParent`. Manual-only accounts require explicit user selection and are excluded from automatic routing and fallbacks. `agentHost` (CLI `--agent-host`) names a paired computer whose Claude Code does the thinking while the worker's folder, worktree and closure stay on this one; `orch_targets` lists them in `agentHosts`. One that cannot be used is an error, never a reason to run the task here.
- `orch_apply` / `aries worker apply <id> [--remove-worktree] [--path <rel>...] [--overwrite] [--json]`
- `orch_cleanup` / `aries worker cleanup <id> [--force] [--json]`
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
