// Interactive & automated visual showcase of Aries Multi-Agent Orchestration V2:
// Runs the real Electron Desktop app against a throwaway HOME + real local git
// repo + real on-disk git worktrees + real `target/debug/aries-service`.
// Never touches `~/.aries` or spends real tokens.
//
// Usage:
//   node e2e/demo-orchestration-v2.mjs --capture [--shots-dir /abs/path]
//   node e2e/demo-orchestration-v2.mjs --live

import { execFileSync } from 'node:child_process'
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { startMock } from './mock-anthropic.mjs'

const desktop = join(dirname(fileURLToPath(import.meta.url)), '..')
const require = createRequire(join(desktop, 'package.json'))
const { _electron } = require('playwright-core')
const electronPath = require('electron')
const realService = process.env.ARIES_SERVICE_BIN || join(desktop, '..', 'target', 'debug', 'aries-service')

const argv = process.argv.slice(2)
const captureMode = argv.includes('--capture')
const shotsArgIdx = argv.indexOf('--shots-dir')
const shotsDir =
  shotsArgIdx >= 0 && argv[shotsArgIdx + 1] ? argv[shotsArgIdx + 1] : join(desktop, 'e2e', 'shots', 'demo-v2')

const root = realpathSync(mkdtempSync(join(tmpdir(), 'aries-demo-v2-')))
const home = join(root, 'home')
const serviceHome = join(home, '.aries', 'service')
const timelinesDir = join(serviceHome, 'timelines')
const worktreesRoot = join(serviceHome, 'worktrees')
const mockBin = join(root, 'bin')
const project = join(home, 'aries-app')

mkdirSync(project, { recursive: true })
mkdirSync(timelinesDir, { recursive: true })
mkdirSync(worktreesRoot, { recursive: true })
mkdirSync(mockBin, { recursive: true })
mkdirSync(join(home, '.codex'), { recursive: true })
writeFileSync(join(home, '.codex', 'auth.json'), JSON.stringify({ tokens: { access_token: 'mock-codex-token' } }))
if (captureMode) mkdirSync(shotsDir, { recursive: true })

const installBin = (name, body) => {
  const p = join(mockBin, name)
  writeFileSync(p, body)
  chmodSync(p, 0o700)
  return p
}

const serviceWrapper = installBin(
  'aries-service',
  `#!/bin/sh
export PATH="${mockBin}:${dirname(realService)}:$PATH"
exec "${realService}" "$@"
`,
)

// Mock Claude CLI for live follow-ups or side chats inside the interactive demo
installBin(
  'claude',
  `#!/bin/sh
if [ "$1" = "--version" ]; then echo "2.1.0 (Claude Code)"; exit 0; fi
say() { printf '%s\\n' "$1"; }
say '{"type":"system","subtype":"init","session_id":"claude-demo-1"}'
while IFS= read -r line; do
  case "$line" in
    *'"type":"control_request"'*)
      rid=$(printf '%s' "$line" | sed -n 's/.*"request_id":"\\([^"]*\\)".*/\\1/p')
      say "{\\"type\\":\\"control_response\\",\\"response\\":{\\"subtype\\":\\"success\\",\\"request_id\\":\\"$rid\\",\\"response\\":{\\"commands\\":[]}}}"
      ;;
    *'"type":"user"'*)
      say '{"type":"assistant","message":{"content":[{"type":"text","text":"已收到你的追问，当前所有编排状态均已与本地 Git 和 Worktree 真实对齐。"}]}}'
      say '{"type":"result","subtype":"success","session_id":"claude-demo-1"}'
      ;;
  esac
done
`,
)

// Mock Codex CLI supporting:
//   - DEMO_APPROVAL: runs a command and pauses on a REAL approval card until approved/denied
//   - DEMO_LIVE_WORK:<cmd>: stays live with an active inProgress tool step
//   - Normal follow-ups: replies cleanly
installBin(
  'codex',
  `#!/bin/sh
if [ "$1" = "--version" ]; then echo "codex-cli 0.99.0"; exit 0; fi
case " $* " in *" app-server "*) ;; *) exit 0 ;; esac
say() { printf '%s\\n' "$1"; }
while IFS= read -r line; do
  id=$(printf '%s' "$line" | sed -n 's/.*"id":\\([0-9]*\\).*/\\1/p')
  case "$line" in
    *'"method":"initialize"'*) say "{\\"id\\":$id,\\"result\\":{}}" ;;
    *'"method":"thread/start"'*)
      case "$line" in
        *'"ephemeral":true'*) say "{\\"id\\":$id,\\"result\\":{\\"thread\\":{\\"id\\":\\"codex-demo-ephemeral\\"}}}" ;;
        *) say "{\\"id\\":$id,\\"result\\":{\\"thread\\":{\\"id\\":\\"codex-demo-1\\"}}}" ;;
      esac ;;
    *'"method":"thread/name/set"'*) say "{\\"id\\":$id,\\"result\\":{}}" ;;
    *'"method":"skills/list"'*) say "{\\"id\\":$id,\\"result\\":{\\"data\\":[]}}" ;;
    *'"method":"thread/resume"'*) say "{\\"id\\":$id,\\"result\\":{\\"thread\\":{\\"id\\":\\"codex-demo-1\\"}}}" ;;
    *'"id":9001'*'"result"'*)
      say '{"method":"item/completed","params":{"item":{"type":"commandExecution","id":"c-appr","command":"pnpm --filter @aries/core test && git push --dry-run","status":"completed"}}}'
      say '{"method":"item/started","params":{"item":{"type":"agentMessage","id":"m-appr","text":""}}}'
      say '{"method":"item/agentMessage/delta","params":{"itemId":"m-appr","delta":"审批已通过，全量测试与推送预检全部通过！"}}'
      say '{"method":"item/completed","params":{"item":{"type":"agentMessage","id":"m-appr","text":"审批已通过，全量测试与推送预检全部通过！"}}}'
      say '{"method":"turn/completed","params":{"turn":{"id":"turn-appr","status":"completed"}}}'
      ;;
    *'"method":"turn/start"'*)
      if printf '%s' "$line" | grep -q "DEMO_APPROVAL"; then
        say "{\\"id\\":$id,\\"result\\":{\\"turn\\":{\\"id\\":\\"turn-appr\\"}}}"
        say '{"method":"turn/started","params":{"turn":{"id":"turn-appr"}}}'
        say '{"method":"item/started","params":{"item":{"type":"commandExecution","id":"c-appr","command":"pnpm --filter @aries/core test && git push --dry-run","status":"inProgress"}}}'
        say '{"id":9001,"method":"item/commandExecution/requestApproval","params":{"itemId":"c-appr","command":"pnpm --filter @aries/core test && git push --dry-run","cwd":".","reason":"需要确认运行全量回归测试并预检推送状态"}}'
      elif printf '%s' "$line" | grep -q "DEMO_LIVE_WORK:"; then
        cmd=$(printf '%s' "$line" | sed -n 's/.*DEMO_LIVE_WORK:\\([^"\\\\]*\\).*/\\1/p')
        [ -z "$cmd" ] && cmd="cargo test -p aries-service"
        say "{\\"id\\":$id,\\"result\\":{\\"turn\\":{\\"id\\":\\"turn-live\\"}}}"
        say '{"method":"turn/started","params":{"turn":{"id":"turn-live"}}}'
        say "{\\"method\\":\\"item/started\\",\\"params\\":{\\"item\\":{\\"type\\":\\"commandExecution\\",\\"id\\":\\"c-live\\",\\"command\\":\\"$cmd\\",\\"status\\":\\"inProgress\\"}}}"
      else
        reply="已收到追问并完成核验。"
        say "{\\"id\\":$id,\\"result\\":{\\"turn\\":{\\"id\\":\\"turn-ok\\"}}}"
        say '{"method":"turn/started","params":{"turn":{"id":"turn-ok"}}}'
        say '{"method":"item/started","params":{"item":{"type":"agentMessage","id":"m-ok","text":""}}}'
        say "{\\"method\\":\\"item/agentMessage/delta\\",\\"params\\":{\\"itemId\\":\\"m-ok\\",\\"delta\\":\\"$reply\\"}}"
        say "{\\"method\\":\\"item/completed\\",\\"params\\":{\\"item\\":{\\"type\\":\\"agentMessage\\",\\"id\\":\\"m-ok\\",\\"text\\":\\"$reply\\"}}}"
        say '{"method":"turn/completed","params":{"turn":{"id":"turn-ok","status":"completed"}}}'
      fi
      ;;
  esac
done
`,
)

// ---------------------------------------------------------------------------
// 1. Build a real local Git repository + real worktrees on disk
// ---------------------------------------------------------------------------
const git = (cwd, ...args) =>
  execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()

mkdirSync(join(project, 'src'), { recursive: true })
mkdirSync(join(project, 'mobile', 'src', 'components'), { recursive: true })
mkdirSync(join(project, 'mobile', 'src', 'features', 'changes'), { recursive: true })
mkdirSync(join(project, 'packages', 'core', 'src'), { recursive: true })

writeFileSync(join(project, 'README.md'), '# Aries Demo Workspace\n\nMulti-agent orchestration V2 live showcase.\n')
writeFileSync(
  join(project, 'mobile', 'src', 'components', 'WorkingMark.tsx'),
  'export const WorkingMark = () => null\n',
)
writeFileSync(
  join(project, 'mobile', 'src', 'features', 'changes', 'DiffView.tsx'),
  'export const DiffView = () => null\n',
)
writeFileSync(join(project, 'packages', 'core', 'src', 'fold.ts'), 'export function foldAs() { return [] }\n')
writeFileSync(join(project, 'src', 'app.ts'), 'export const version = "0.2.177"\n')

git(project, 'init', '-q', '-b', 'main')
git(project, 'add', '.')
git(
  project,
  '-c',
  'user.email=demo@aries.dev',
  '-c',
  'user.name=Aries Demo',
  'commit',
  '-qm',
  'chore: initial baseline',
)
const baseSha = git(project, 'rev-parse', 'HEAD')

// Create 4 real on-disk worktrees for Scenario 1 whose changes are ALSO merged onto `main`
// so `reconcileWorkers()` genuinely verifies `worktree_changes_already_in_target()` -> `已合并`
// and clicking `清理已完成` genuinely removes them from disk!
const s1Worktrees = [
  {
    id: 'w-s1-2a',
    branch: 'aries/demo-stage2a-workingmark',
    file: 'mobile/src/components/WorkingMark.tsx',
    content: 'export const WorkingMark = ({ size = 16 }: { size?: number }) => (size <= 24 ? "compact-gpu" : "full")\n',
  },
  {
    id: 'w-s1-2b',
    branch: 'aries/demo-stage2b-diffview',
    file: 'mobile/src/features/changes/DiffView.tsx',
    content: 'export const DiffView = () => "LegendList-recycled-diff-view"\n',
  },
  {
    id: 'w-s1-1a',
    branch: 'aries/demo-stage1a-foldcache',
    file: 'packages/core/src/fold.ts',
    content: 'const cache = new WeakMap()\nexport function foldAs() { return cache }\n',
  },
  {
    id: 'w-s1-1b',
    branch: 'aries/demo-stage1b-hotpath',
    file: 'src/app.ts',
    content: 'export const version = "0.2.178"\nexport const hotpathIsolated = true\n',
  },
]

const wtDirs = {}
for (const wt of s1Worktrees) {
  const dir = join(worktreesRoot, wt.id)
  git(project, 'worktree', 'add', '-q', '-b', wt.branch, dir, baseSha)
  writeFileSync(join(dir, wt.file), wt.content)
  // Also commit the exact same merged result onto `main` (simulating squash-merged PRs #342 & #343)
  writeFileSync(join(project, wt.file), wt.content)
  wtDirs[wt.id] = dir
}

// Scenario 3 Worker B: agent-managed worktree whose test file is already committed on `main`
const s3MergedDir = join(worktreesRoot, 'w-s3-merged')
git(project, 'worktree', 'add', '-q', '-b', 'aries/demo-s3-agent-tests', s3MergedDir, baseSha)
const mergedTestContent = `import { describe, it, expect } from 'vitest'\n\ndescribe('auth cache baseline', () => {\n  it('keeps ttl bounded', () => {\n    expect(60_000).toBeGreaterThan(0)\n  })\n})\n`
writeFileSync(join(s3MergedDir, 'src', 'auth-cache.test.ts'), mergedTestContent)
writeFileSync(join(project, 'src', 'auth-cache.test.ts'), mergedTestContent)

git(project, 'add', '.')
git(
  project,
  '-c',
  'user.email=demo@aries.dev',
  '-c',
  'user.name=Aries Demo',
  'commit',
  '-qm',
  'feat: squash merge PR #342 & #343 (mobile perf + baseline tests)',
)
const mainSha = git(project, 'rev-parse', 'HEAD')

// Scenario 3 Worker A: user-initiated worktree with REAL unmerged edits (so Preview Diff + Apply work live!)
const s3UserDir = join(worktreesRoot, 'w-s3-user')
git(project, 'worktree', 'add', '-q', '-b', 'aries/demo-s3-user-auth', s3UserDir, mainSha)
writeFileSync(
  join(s3UserDir, 'src', 'auth-cache.ts'),
  `export interface CacheEntry<T> {\n  value: T\n  expiresAt: number\n}\n\nexport class AuthTokenCache {\n  private readonly entries = new Map<string, CacheEntry<string>>()\n\n  constructor(private readonly ttlMs = 60_000) {}\n\n  get(key: string, now = Date.now()): string | undefined {\n    const hit = this.entries.get(key)\n    if (!hit) return undefined\n    if (hit.expiresAt <= now) {\n      this.entries.delete(key)\n      return undefined\n    }\n    return hit.value\n  }\n\n  set(key: string, value: string, now = Date.now()): void {\n    this.entries.set(key, { value, expiresAt: now + this.ttlMs })\n  }\n\n  clear(): void {\n    this.entries.clear()\n  }\n}\n`,
)
writeFileSync(
  join(s3UserDir, 'README.md'),
  '# Aries Demo Workspace\n\nMulti-agent orchestration V2 live showcase.\n\n- Added `AuthTokenCache` middleware in `src/auth-cache.ts`.\n',
)

// ---------------------------------------------------------------------------
// 2. Seed rich state.json + timelines/<id>.jsonl covering all 4 demo scenarios
// ---------------------------------------------------------------------------
const nowMs = Date.now()
const ts = (minsAgo) => new Date(nowMs - minsAgo * 60_000).toISOString()

const projectId = 'proj-demo-v2'
const workspaceId = 'ws-demo-v2'

const writeTimeline = (agentId, items) => {
  const lines = items.map((item, idx) => JSON.stringify({ s: idx + 1, e: idx + 1, i: item }))
  writeFileSync(join(timelinesDir, `${agentId}.jsonl`), `${lines.join('\n')}\n`)
}

const makeAgent = ({
  id,
  title,
  provider = 'claude',
  model = 'claude-opus-4-6',
  status = 'idle',
  createdAt,
  updatedAt,
  lastUserMessageAt,
  lineage,
  segments,
  requiresAttention = false,
  attentionReason = null,
  cwd = project,
}) => ({
  id,
  workspaceId,
  title,
  provider,
  model,
  cwd,
  status,
  createdAt,
  updatedAt: updatedAt ?? createdAt,
  lastUserMessageAt: lastUserMessageAt ?? updatedAt ?? createdAt,
  archivedAt: null,
  pinnedAt: null,
  requiresAttention,
  attentionReason,
  pendingPermissions: [],
  labels: { 'aries.named': '1' },
  ...(lineage?.parentAgentId ? { parentAgentId: lineage.parentAgentId } : {}),
  ...(lineage ? { lineage } : {}),
  ...(segments ? { segments } : {}),
})

// ---- Scenario 1: 重度 2 阶段多 Agent 协作（8 子任务，1 诚实中断，4 已合并 worktree） ----
const s1Id = 'agent-demo-s1-heavy'
const s1Workers = [
  makeAgent({
    id: 'w-s1-2a',
    title: 'Stage 2A: B3 WorkingMark 减负',
    provider: 'antigravity',
    model: 'gemini-4-neon',
    createdAt: ts(38),
    updatedAt: ts(32),
    cwd: wtDirs['w-s1-2a'],
    lineage: {
      parentAgentId: s1Id,
      rootAgentId: s1Id,
      role: 'worker',
      visibility: 'supervised',
      isolation: 'worktree',
      managedBy: 'agent',
      depth: 1,
      label: 'Stage 2A: B3 WorkingMark 减负',
      wakeGroupId: 'stage2-b3-diff',
      notifyParent: true,
      worktreeDir: wtDirs['w-s1-2a'],
      worktreeBranch: 'aries/demo-stage2a-workingmark',
      baseSha,
      diffStat: { additions: 451, deletions: 178, files: ['mobile/src/components/WorkingMark.tsx'] },
      outcome: 'completed',
    },
  }),
  makeAgent({
    id: 'w-s1-2b',
    title: 'Stage 2B: B1.1 DiffView 迁 LegendList',
    provider: 'codex',
    model: 'teable-ai-gateway/gpt-6.2-astra',
    createdAt: ts(38),
    updatedAt: ts(31),
    cwd: wtDirs['w-s1-2b'],
    lineage: {
      parentAgentId: s1Id,
      rootAgentId: s1Id,
      role: 'worker',
      visibility: 'supervised',
      isolation: 'worktree',
      managedBy: 'agent',
      depth: 1,
      label: 'Stage 2B: B1.1 DiffView 迁 LegendList',
      wakeGroupId: 'stage2-b3-diff',
      notifyParent: true,
      worktreeDir: wtDirs['w-s1-2b'],
      worktreeBranch: 'aries/demo-stage2b-diffview',
      baseSha,
      diffStat: { additions: 94, deletions: 41, files: ['mobile/src/features/changes/DiffView.tsx'] },
      outcome: 'completed',
    },
  }),
  makeAgent({
    id: 'w-s1-2r-parker',
    title: 'Stage 2 Review (B3 WorkingMark + B1.1 DiffView)',
    provider: 'parker',
    model: 'claude-opus-5-5',
    createdAt: ts(30),
    updatedAt: ts(29),
    requiresAttention: true,
    attentionReason: 'interrupted',
    lineage: {
      parentAgentId: s1Id,
      rootAgentId: s1Id,
      role: 'reviewer',
      visibility: 'supervised',
      isolation: 'shared-readonly',
      managedBy: 'agent',
      depth: 1,
      label: 'Stage 2 Review (B3 WorkingMark + B1.1 DiffView)',
      wakeGroupId: 'stage2-b3-diff',
      notifyParent: true,
      outcome: 'interrupted',
      interruptedReason: 'permission check failed: 只读审查模式拦截了未授权的 bash 命令',
    },
  }),
  makeAgent({
    id: 'w-s1-2r-codex',
    title: 'Stage 2 Review (codex/gpt-6.2-sol)',
    provider: 'codex',
    model: 'gpt-6.2-sol',
    createdAt: ts(28),
    updatedAt: ts(25),
    lineage: {
      parentAgentId: s1Id,
      rootAgentId: s1Id,
      role: 'reviewer',
      visibility: 'supervised',
      isolation: 'shared-readonly',
      managedBy: 'agent',
      depth: 1,
      label: 'Stage 2 Review (codex/gpt-6.2-sol)',
      wakeGroupId: 'stage2-b3-diff',
      notifyParent: true,
      outcome: 'completed',
    },
  }),
  makeAgent({
    id: 'w-s1-1a',
    title: 'Stage 1A: foldAs 缓存优化',
    provider: 'codex',
    model: 'teable-ai-gateway/gpt-6.2-astra',
    createdAt: ts(24),
    updatedAt: ts(19),
    cwd: wtDirs['w-s1-1a'],
    lineage: {
      parentAgentId: s1Id,
      rootAgentId: s1Id,
      role: 'worker',
      visibility: 'supervised',
      isolation: 'worktree',
      managedBy: 'agent',
      depth: 1,
      label: 'Stage 1A: foldAs 缓存优化',
      wakeGroupId: 'stage1-b4-hotpath',
      notifyParent: true,
      worktreeDir: wtDirs['w-s1-1a'],
      worktreeBranch: 'aries/demo-stage1a-foldcache',
      baseSha,
      diffStat: { additions: 88, deletions: 10, files: ['packages/core/src/fold.ts'] },
      outcome: 'completed',
    },
  }),
  makeAgent({
    id: 'w-s1-1b',
    title: 'Stage 1B: Mobile 流式热路径与列表清理',
    provider: 'antigravity',
    model: 'claude-opus-5-5',
    createdAt: ts(24),
    updatedAt: ts(16),
    cwd: wtDirs['w-s1-1b'],
    lineage: {
      parentAgentId: s1Id,
      rootAgentId: s1Id,
      role: 'worker',
      visibility: 'supervised',
      isolation: 'worktree',
      managedBy: 'agent',
      depth: 1,
      label: 'Stage 1B: Mobile 流式热路径与列表清理',
      wakeGroupId: 'stage1-b4-hotpath',
      notifyParent: true,
      worktreeDir: wtDirs['w-s1-1b'],
      worktreeBranch: 'aries/demo-stage1b-hotpath',
      baseSha,
      diffStat: { additions: 710, deletions: 286, files: ['src/app.ts'] },
      outcome: 'completed',
    },
  }),
  makeAgent({
    id: 'w-s1-1r-codex',
    title: 'Stage 1 Review (B4 hotpath · codex/gpt-6.2-sol)',
    provider: 'codex',
    model: 'gpt-6.2-sol',
    createdAt: ts(15),
    updatedAt: ts(12),
    lineage: {
      parentAgentId: s1Id,
      rootAgentId: s1Id,
      role: 'reviewer',
      visibility: 'supervised',
      isolation: 'shared-readonly',
      managedBy: 'agent',
      depth: 1,
      label: 'Stage 1 Review (B4 hotpath · codex/gpt-6.2-sol)',
      wakeGroupId: 'stage1-b4-hotpath',
      notifyParent: true,
      outcome: 'completed',
    },
  }),
  makeAgent({
    id: 'w-s1-arch',
    title: 'Mobile 架构边界与回归复核',
    provider: 'claude',
    model: 'claude-sonnet-4-6',
    createdAt: ts(15),
    updatedAt: ts(11),
    lineage: {
      parentAgentId: s1Id,
      rootAgentId: s1Id,
      role: 'reviewer',
      visibility: 'supervised',
      isolation: 'shared-readonly',
      managedBy: 'agent',
      depth: 1,
      label: 'Mobile 架构边界与回归复核',
      wakeGroupId: 'stage1-b4-hotpath',
      notifyParent: true,
      outcome: 'completed',
    },
  }),
]

const s1Parent = makeAgent({
  id: s1Id,
  title: '1. 重度两阶段协作（8 子任务 · 自动折叠）',
  provider: 'parker',
  model: 'gemini-4-neon',
  createdAt: ts(40),
  updatedAt: ts(10),
  lastUserMessageAt: ts(40),
  segments: [{ provider: 'parker', model: 'gemini-4-neon', endedAt: ts(15), summary: '完成 Mobile 端协作架构评估' }],
})

writeTimeline(s1Id, [
  {
    type: 'user_message',
    messageId: 'msg-s1-human',
    text: '把方案 B 的两个阶段（WorkingMark 减负 + DiffView 迁 LegendList + foldAs 缓存 + Mobile 流式热路径隔离）全部并行做完，每个阶段都要跨模型独立 Review，合并进 main 并通过全量验证。',
    at: ts(40),
  },
  {
    type: 'assistant_message',
    text: '已启动阶段 2 的两个并行隔离 worktree（Stage 2A `WorkingMark` + Stage 2B `DiffView`），完成后立刻安排跨模型独立 Review。',
    at: ts(38),
  },
  {
    type: 'user_message',
    messageId: 'msg-s1-del-1',
    source: 'orchestration',
    text: 'Coalesced results from 2 workers',
    orchestration: {
      workers: [
        {
          workerId: 'w-s1-2a',
          label: 'Stage 2A: B3 WorkingMark 减负',
          provider: 'antigravity',
          model: 'gemini-4-neon',
          role: 'worker',
          status: 'completed',
          isolation: 'worktree',
          group: 'stage2-b3-diff',
        },
        {
          workerId: 'w-s1-2b',
          label: 'Stage 2B: B1.1 DiffView 迁 LegendList',
          provider: 'codex',
          model: 'teable-ai-gateway/gpt-6.2-astra',
          role: 'worker',
          status: 'completed',
          isolation: 'worktree',
          group: 'stage2-b3-diff',
        },
      ],
    },
    at: ts(31),
  },
  {
    type: 'assistant_message',
    text: '阶段 2 代码已合入测试分支，已派发 `parker/claude-opus-5-5` 做只读独立代码审查。',
    at: ts(30),
  },
  {
    type: 'user_message',
    messageId: 'msg-s1-del-2',
    source: 'orchestration',
    text: 'Worker result: Stage 2 Review (B3 WorkingMark + B1.1 DiffView) (parker, interrupted)',
    orchestration: {
      workers: [
        {
          workerId: 'w-s1-2r-parker',
          label: 'Stage 2 Review (B3 WorkingMark + B1.1 DiffView)',
          provider: 'parker',
          model: 'claude-opus-5-5',
          role: 'reviewer',
          status: 'interrupted',
          isolation: 'shared-readonly',
          group: 'stage2-b3-diff',
          error: 'permission check failed: 只读审查模式拦截了未授权命令',
        },
      ],
    },
    at: ts(29),
  },
  {
    type: 'assistant_message',
    text: '`parker/claude-opus-5-5` 在只读模式中断，已自动改派 `codex/gpt-6.2-sol` 接手阶段 2 独立 Review。',
    at: ts(28),
  },
  {
    type: 'user_message',
    messageId: 'msg-s1-del-3',
    source: 'orchestration',
    text: 'Worker result: Stage 2 Review (codex/gpt-6.2-sol) (codex, completed)',
    orchestration: {
      workers: [
        {
          workerId: 'w-s1-2r-codex',
          label: 'Stage 2 Review (codex/gpt-6.2-sol)',
          provider: 'codex',
          model: 'gpt-6.2-sol',
          role: 'reviewer',
          status: 'completed',
          isolation: 'shared-readonly',
          group: 'stage2-b3-diff',
        },
      ],
    },
    at: ts(25),
  },
  {
    type: 'assistant_message',
    text: '阶段 2 PR #342 已通过审查并合入 `main`。已启动阶段 1 两个并行子任务（`foldAs` 缓存 + Mobile 热路径隔离）。',
    at: ts(24),
  },
  {
    type: 'user_message',
    messageId: 'msg-s1-del-4',
    source: 'orchestration',
    text: 'Coalesced results from 2 workers',
    orchestration: {
      workers: [
        {
          workerId: 'w-s1-1a',
          label: 'Stage 1A: foldAs 缓存优化',
          provider: 'codex',
          model: 'teable-ai-gateway/gpt-6.2-astra',
          role: 'worker',
          status: 'completed',
          isolation: 'worktree',
          group: 'stage1-b4-hotpath',
        },
        {
          workerId: 'w-s1-1b',
          label: 'Stage 1B: Mobile 流式热路径与列表清理',
          provider: 'antigravity',
          model: 'claude-opus-5-5',
          role: 'worker',
          status: 'completed',
          isolation: 'worktree',
          group: 'stage1-b4-hotpath',
        },
      ],
    },
    at: ts(16),
  },
  {
    type: 'user_message',
    messageId: 'msg-s1-del-5',
    source: 'orchestration',
    text: 'Coalesced results from 2 workers',
    orchestration: {
      workers: [
        {
          workerId: 'w-s1-1r-codex',
          label: 'Stage 1 Review (B4 hotpath · codex/gpt-6.2-sol)',
          provider: 'codex',
          model: 'gpt-6.2-sol',
          role: 'reviewer',
          status: 'completed',
          isolation: 'shared-readonly',
          group: 'stage1-b4-hotpath',
        },
        {
          workerId: 'w-s1-arch',
          label: 'Mobile 架构边界与回归复核',
          provider: 'claude',
          model: 'claude-sonnet-4-6',
          role: 'reviewer',
          status: 'completed',
          isolation: 'shared-readonly',
          group: 'stage1-b4-hotpath',
        },
      ],
    },
    at: ts(11),
  },
  {
    type: 'assistant_message',
    text:
      '### 两个阶段已全部完成、跨模型复核并通过全量校验\n\n' +
      '1. **阶段 2（PR #342）**：\n' +
      '   - `WorkingMark` 小尺寸改纯 GPU 动画，`LotusMark` 16px 路径从 ~240 压至 64；\n' +
      '   - `DiffView` 迁至 `LegendList` 分类回收，补齐 `extraData` 防止切语言/主题缓存失效。\n' +
      '2. **阶段 1（PR #343）**：\n' +
      '   - `foldAs` 引入双层 `WeakMap` 缓存，彻底消除 32ms 流式帧全量 `JSON.stringify`；\n' +
      '   - 隔离聊天顶栏与输入框订阅，4 项 P2 Review 意见已全部修复并合入 `main`。\n\n' +
      '> 提示：你可以点击上方的 **「多 Agent 协作」** 折叠条展开 2 个阶段全部 8 个子任务回传记录（含 1 个诚实标记为「已中断」的审查），或点右上角 **「摘要」** 体验自动对齐为「已合并」与一键 **「清理已完成」**！',
    at: ts(10),
  },
])

for (const w of s1Workers) {
  const isInterrupted = w.lineage?.outcome === 'interrupted'
  writeTimeline(w.id, [
    { type: 'user_message', messageId: `m-${w.id}`, text: `执行子任务：${w.title}`, at: w.createdAt },
    ...(isInterrupted
      ? [
          {
            type: 'tool_call',
            callId: `tc-${w.id}`,
            name: 'shell',
            status: 'failed',
            detail: { type: 'shell', command: 'git diff HEAD~1 --stat' },
            error: 'permission check failed: bash read-only policy denied command',
            at: w.updatedAt,
          },
          {
            type: 'assistant_message',
            text: '无法在当前受限只读沙箱中执行该命令，任务已中断，请改派原生只读审查器。',
            at: w.updatedAt,
          },
        ]
      : [
          {
            type: 'assistant_message',
            text: `已完成「${w.title}」，所有改动均通过本地单测与静态检查。`,
            at: w.updatedAt,
          },
        ]),
  ])
}

// ---- Scenario 2: 高并发实时协作（6 并行运行中 + 1 真实待审批 + 1 已中断） ----
const s2Id = 'agent-demo-s2-live'
const s2Parent = makeAgent({
  id: s2Id,
  title: '2. 高并发实时协作（6 并行 + 1 待审批）',
  provider: 'claude',
  model: 'claude-opus-4-6',
  createdAt: ts(8),
  updatedAt: ts(1),
  lastUserMessageAt: ts(2),
})
const s2Interrupted = makeAgent({
  id: 'w-s2-interrupted',
  title: '安全规则扫描（沙箱拦截示例）',
  provider: 'parker',
  model: 'claude-opus-5-5',
  createdAt: ts(3),
  updatedAt: ts(2),
  requiresAttention: true,
  attentionReason: 'interrupted',
  lineage: {
    parentAgentId: s2Id,
    rootAgentId: s2Id,
    role: 'reviewer',
    visibility: 'supervised',
    isolation: 'shared-readonly',
    managedBy: 'agent',
    depth: 1,
    label: '安全规则扫描（沙箱拦截示例）',
    wakeGroupId: 'phase-api-core',
    notifyParent: true,
    outcome: 'interrupted',
    interruptedReason: 'permission check failed: 尝试写入只读工作区被拒绝',
  },
})
writeTimeline(s2Interrupted.id, [
  { type: 'user_message', messageId: 'm-s2-int', text: '扫描全仓库权限策略', at: ts(3) },
  {
    type: 'tool_call',
    callId: 'tc-s2-int',
    name: 'shell',
    status: 'failed',
    detail: { type: 'shell', command: 'sed -i s/foo/bar/ policy.rs' },
    error: 'permission check failed: read-only policy rejected sed -i',
    at: ts(2),
  },
])
writeTimeline(s2Id, [
  {
    type: 'user_message',
    messageId: 'msg-s2-human',
    text: '并发执行后端 API 校验、Core 单测、iOS/Android 打包预检和发布前审批检查。',
    at: ts(2),
  },
  {
    type: 'assistant_message',
    text: '已分 2 个阶段并发派发 6 个实时子任务（其中「集成测试与推送预检」正在等待你的权限审批），结果完成后会自动汇总回传。',
    at: ts(2),
  },
])

// ---- Scenario 3: Worktree 归属对照（人工派发可合入 vs 主 Agent 托管已合并） ----
const s3Id = 'agent-demo-s3-ownership'
const s3Parent = makeAgent({
  id: s3Id,
  title: '3. Worktree 归属对照（人工 vs 主 Agent）',
  provider: 'claude',
  model: 'claude-opus-4-6',
  createdAt: ts(18),
  updatedAt: ts(5),
  lastUserMessageAt: ts(18),
})
const s3UserWorker = makeAgent({
  id: 'w-s3-user',
  title: '重构认证缓存中间件（人工派发）',
  provider: 'codex',
  model: 'gpt-6.2-astra',
  createdAt: ts(16),
  updatedAt: ts(7),
  cwd: s3UserDir,
  lineage: {
    parentAgentId: s3Id,
    rootAgentId: s3Id,
    role: 'worker',
    visibility: 'supervised',
    isolation: 'worktree',
    managedBy: 'user',
    depth: 1,
    label: '重构认证缓存中间件（人工派发）',
    wakeGroupId: 'auth-refactor',
    notifyParent: true,
    worktreeDir: s3UserDir,
    worktreeBranch: 'aries/demo-s3-user-auth',
    baseSha: mainSha,
    diffStat: { additions: 28, deletions: 0, files: ['src/auth-cache.ts', 'README.md'] },
    outcome: 'completed',
  },
})
const s3AgentWorker = makeAgent({
  id: 'w-s3-merged',
  title: '补齐缓存基准单测（主 Agent 托管）',
  provider: 'antigravity',
  model: 'gemini-4-neon',
  createdAt: ts(16),
  updatedAt: ts(8),
  cwd: s3MergedDir,
  lineage: {
    parentAgentId: s3Id,
    rootAgentId: s3Id,
    role: 'worker',
    visibility: 'supervised',
    isolation: 'worktree',
    managedBy: 'agent',
    depth: 1,
    label: '补齐缓存基准单测（主 Agent 托管）',
    wakeGroupId: 'auth-refactor',
    notifyParent: true,
    worktreeDir: s3MergedDir,
    worktreeBranch: 'aries/demo-s3-agent-tests',
    baseSha,
    diffStat: { additions: 8, deletions: 0, files: ['src/auth-cache.test.ts'] },
    outcome: 'completed',
  },
})
writeTimeline(s3Id, [
  {
    type: 'user_message',
    messageId: 'msg-s3-human',
    text: '演示两种 Worktree 归属：我手动 `/delegate` 派发的中间件重构应该给我保留「预览 Diff / 合入」按钮，而主 Agent 自己派生并已经合进主干的单测 worktree 不应该再出现幽灵「合入」按钮。',
    at: ts(18),
  },
  {
    type: 'user_message',
    messageId: 'msg-s3-del',
    source: 'orchestration',
    text: 'Coalesced results from 2 workers',
    orchestration: {
      workers: [
        {
          workerId: 'w-s3-user',
          label: '重构认证缓存中间件（人工派发）',
          provider: 'codex',
          model: 'gpt-6.2-astra',
          role: 'worker',
          status: 'completed',
          isolation: 'worktree',
          group: 'auth-refactor',
        },
        {
          workerId: 'w-s3-merged',
          label: '补齐缓存基准单测（主 Agent 托管）',
          provider: 'antigravity',
          model: 'gemini-4-neon',
          role: 'worker',
          status: 'completed',
          isolation: 'worktree',
          group: 'auth-refactor',
        },
      ],
    },
    at: ts(6),
  },
  {
    type: 'assistant_message',
    text:
      '### 归属权对照就绪\n\n' +
      '- **重构认证缓存中间件（人工派发，`managedBy: "user"`）**：真实修改了 `src/auth-cache.ts` 与 `README.md`，在右上角 **「摘要」**、底部悬浮胶囊及 **「待处理」** 页面均保留真实的 **预览 Diff** 与 **合入** 按钮（点击即可真正写入主仓库！）。\n' +
      '- **补齐缓存基准单测（主 Agent 托管，`managedBy: "agent"`）**：其改动已在 `main` 分支中，打开 **「摘要」** 时自动对账标记为 **「已合并」**，彻底消灭幽灵合入按钮与误报红点。',
    at: ts(5),
  },
])
writeTimeline(s3UserWorker.id, [
  { type: 'user_message', messageId: 'm-s3-u', text: '在隔离 worktree 中实现 AuthTokenCache', at: ts(16) },
  {
    type: 'assistant_message',
    text: '已在独立 worktree 创建 `src/auth-cache.ts`（含 TTL 过期清理逻辑）并更新 `README.md`，等待你审阅 Diff 后合入主仓库。',
    at: ts(7),
  },
])
writeTimeline(s3AgentWorker.id, [
  { type: 'user_message', messageId: 'm-s3-a', text: '补齐 auth-cache 基准单测', at: ts(16) },
  {
    type: 'assistant_message',
    text: '已编写 `src/auth-cache.test.ts` 并由主 Agent 合入 `main`。',
    at: ts(8),
  },
])

// ---- Scenario 4: 历史旧时间线零迁移兼容验证（无 orchestration 元数据） ----
const s4Id = 'agent-demo-s4-legacy'
const s4Parent = makeAgent({
  id: s4Id,
  title: '4. 历史旧记录零迁移兼容验证',
  provider: 'antigravity',
  model: 'gemini-4-neon',
  createdAt: ts(55),
  updatedAt: ts(45),
  lastUserMessageAt: ts(55),
})
writeTimeline(s4Id, [
  {
    type: 'user_message',
    messageId: 'msg-s4-human',
    text: '验证旧版服务写入的纯文本回传记录（不含 V2 结构化字段、含嵌套括号与内部网关前缀）能否自动升级为干净的中文折叠条与单行跳转条。',
    at: ts(55),
  },
  {
    type: 'assistant_message',
    text: '正在等待旧格式回传数据解析结果……',
    at: ts(54),
  },
  {
    type: 'user_message',
    messageId: 'msg-s4-legacy-1',
    source: 'orchestration',
    // Intentionally NO `orchestration` metadata — tests legacy fallback parser!
    text: 'Worker result: Stage 2 Review (B3 WorkingMark + B1.1 DiffView) (parker, completed)',
    at: ts(50),
  },
  {
    type: 'user_message',
    messageId: 'msg-s4-legacy-2',
    source: 'orchestration',
    text:
      'Coalesced results from 2 workers\n' +
      '- Stage 1A: foldAs 缓存优化 (codex/teable-ai-gateway/gpt-6.2-astra) · completed\n' +
      '- Stage 1B: Mobile 流式热路径与列表清理 (antigravity/claude-opus-5-5) · completed',
    at: ts(47),
  },
  {
    type: 'assistant_message',
    text:
      '### 历史旧数据兼容验证通过\n\n' +
      '点击上方 **「多 Agent 协作 · 3 个子任务」** 展开即可看到：\n' +
      '1. `Stage 2 Review (B3 WorkingMark + B1.1 DiffView)` 括号内的关键信息完整保留，不再被贪婪正则截成重复的 `Stage 2 Review`；\n' +
      '2. `codex/teable-ai-gateway/gpt-6.2-astra` 自动剥离内部网关前缀，干净展示为 `Codex · gpt-6.2-astra`；\n' +
      '3. 原始英文 `Coalesced results from 2 workers` 与灰色大盒子彻底消失，全程零英文泄漏。',
    at: ts(45),
  },
])

const agentsMap = {}
for (const a of [s1Parent, ...s1Workers, s2Parent, s2Interrupted, s3Parent, s3UserWorker, s3AgentWorker, s4Parent]) {
  agentsMap[a.id] = a
}

const stateJson = {
  projects: {
    [projectId]: {
      projectId,
      projectRootPath: project,
      projectDisplayName: 'aries-demo',
      projectKind: 'git',
      archivedAt: null,
    },
  },
  workspaces: {
    [workspaceId]: {
      id: workspaceId,
      projectId,
      projectRootPath: project,
      projectDisplayName: 'aries-demo',
      projectKind: 'git',
      workspaceDirectory: project,
      name: 'main',
      workspaceKind: 'local_checkout',
      status: 'ready',
      gitRuntime: { currentBranch: 'main', baseBranch: 'main' },
      diffStat: { additions: 0, deletions: 0 },
      activityAt: ts(1),
      archivedAt: null,
    },
  },
  agents: agentsMap,
  creations: {},
  schedules: {},
  runs: {},
  seen: {},
  labels: {},
  subagents: {},
  inbox: {},
  boards: {},
}

writeFileSync(join(serviceHome, 'state.json'), JSON.stringify(stateJson, null, 2))

const mock = await startMock()
writeFileSync(
  join(serviceHome, 'config.json'),
  JSON.stringify({
    providers: {
      claude: { env: { ANTHROPIC_BASE_URL: `http://127.0.0.1:${mock.port}`, ANTHROPIC_API_KEY: 'sk-ant-mock' } },
    },
  }),
)

// ---------------------------------------------------------------------------
// 3. Launch real Electron Desktop app (`ARIES_LANG=zh`, 1440x900)
// ---------------------------------------------------------------------------
const env = {
  ...process.env,
  ARIES_LANG: 'zh',
  HOME: home,
  ARIES_USER_DATA: join(root, 'user-data'),
  ARIES_SERVICE_HOME: serviceHome,
  ARIES_SERVICE_BIN: serviceWrapper,
  ARIES_E2E: '1',
  ...(captureMode ? {} : { ARIES_E2E_VISIBLE: '1' }),
}
delete env.ELECTRON_RUN_AS_NODE

const app = await _electron.launch({
  executablePath: electronPath,
  args: [desktop, `--user-data-dir=${join(root, 'user-data')}`],
  cwd: desktop,
  env,
})
const page = await app.firstWindow()
const errors = []
page.on('pageerror', (e) => errors.push(`pageerror: ${e.message}`))
page.on('console', (m) => m.type() === 'error' && errors.push(`console.error: ${m.text()}`))
await page.setViewportSize({ width: 1440, height: 900 }).catch(() => {})
if (captureMode) {
  await page.emulateMedia({ reducedMotion: 'reduce' })
}

await page.locator('[data-conn="open"]').first().waitFor({ timeout: 30_000 })

async function rpc(type, body = {}) {
  const pid = JSON.parse(readFileSync(join(serviceHome, 'aries.pid'), 'utf8'))
  const token = readFileSync(join(serviceHome, 'local-credential'), 'utf8').trim()
  const ws = new WebSocket(`ws://${pid.listen}/ws`)
  const requestId = crypto.randomUUID()
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`${type} timed out`)), 30_000)
    ws.onopen = () => {
      ws.send(JSON.stringify({ type: 'hello', protocolVersion: 1, auth: { kind: 'localCredential', token } }))
      ws.send(JSON.stringify({ type: 'session', message: { ...body, type, requestId } }))
    }
    ws.onmessage = (e) => {
      if (typeof e.data !== 'string') return
      const frame = JSON.parse(e.data)
      if (frame.message?.payload?.requestId !== requestId) return
      clearTimeout(timer)
      ws.close()
      if (frame.message.type === 'rpc_error') reject(new Error(frame.message.payload.error))
      else resolve(frame.message.payload)
    }
    ws.onerror = () => reject(new Error('Could not reach aries-service'))
  })
}

// Spawn 6 real live workers under Scenario 2 (5 actively running + 1 waiting for real approval!)
const liveSpecs = [
  {
    label: 'Rust 服务端编排单测',
    group: 'phase-api-core',
    prompt: 'DEMO_LIVE_WORK:cargo test -p aries-service --test orchestration',
  },
  {
    label: 'Core 折叠与模型校验',
    group: 'phase-api-core',
    prompt: 'DEMO_LIVE_WORK:vitest run packages/core/src/fold.test.ts',
  },
  {
    label: '集成测试与推送预检（待审批）',
    group: 'phase-api-core',
    isolation: 'worktree',
    modeId: 'default',
    prompt: 'DEMO_APPROVAL',
  },
  {
    label: 'Desktop 渲染层打包预检',
    group: 'phase-ui-polish',
    prompt: 'DEMO_LIVE_WORK:electron-vite build',
  },
  {
    label: 'iOS Expo Bundle 校验',
    group: 'phase-ui-polish',
    prompt: 'DEMO_LIVE_WORK:npx expo export --platform ios',
  },
  {
    label: 'Android Expo Bundle 校验',
    group: 'phase-ui-polish',
    prompt: 'DEMO_LIVE_WORK:npx expo export --platform android',
  },
]

for (const spec of liveSpecs) {
  await rpc('agent.worker.spawn.request', {
    parentAgentId: s2Id,
    provider: 'codex',
    role: 'worker',
    isolation: spec.isolation ?? 'shared-readonly',
    ...(spec.modeId ? { modeId: spec.modeId } : {}),
    label: spec.label,
    wakeGroupId: spec.group,
    notifyParent: true,
    prompt: spec.prompt,
  })
}
// Wait briefly so live workers emit their inProgress steps & approval request
await page.waitForTimeout(1200)

const cleanup = async () => {
  await app.close().catch(() => {})
  try {
    execFileSync(serviceWrapper, ['daemon', 'stop', '--home', serviceHome], { env, stdio: 'ignore' })
  } catch {}
  mock.server.close()
  rmSync(root, { recursive: true, force: true })
}

if (captureMode) {
  try {
    const shot = async (name) => {
      const p = join(shotsDir, `${name}.png`)
      await page.screenshot({ path: p })
      console.log(`captured ${p}`)
    }

    // Close right Explorer initially (open by default on a fresh profile) so the 1440px viewport showcases wide pinned Summary cleanly
    const explorerCloseBtn = page
      .getByRole('button', { name: '切换资源面板' })
      .or(page.getByRole('button', { name: 'Toggle explorer' }))
      .first()
    await page.getByText('1. 重度两阶段协作').first().waitFor({ timeout: 10_000 })
    await page.getByText('1. 重度两阶段协作').first().click()
    await explorerCloseBtn.click().catch(() => {})
    await page.waitForTimeout(250)

    // ---- Shot 1: Scenario 1 collapsed (clean sidebar + collapsed OrchestrationRunRow + pinned Summary auto-reconciled) ----
    await page.getByTestId('orchestration-run-row').first().waitFor({ timeout: 10_000 })
    await page.getByTestId('session-inspector-trigger').click()
    await page.getByTestId('session-inspector').waitFor({ timeout: 10_000 })
    // Wait for auto-reconcile to flip all 4 merged worktrees to 已合并 & show 清理已完成
    await page.getByTestId('inspector-cleanup-settled-btn').waitFor({ timeout: 10_000 })
    await page.waitForTimeout(400)
    await shot('demo-01-s1-collapsed-and-summary')

    // ---- Shot 2: Scenario 1 expanded run + side-by-side WorkerView (interrupted parker review) ----
    await page.getByTestId('session-inspector-trigger').click()
    await page.getByTestId('orchestration-run-row').first().locator('button').first().click()
    await page.getByTestId('orchestration-delivery').first().waitFor({ timeout: 10_000 })
    await page
      .getByRole('button', { name: /Stage 2 Review \(B3 WorkingMark/ })
      .first()
      .click()
    await page.getByTestId('workers-panel').waitFor({ timeout: 10_000 })
    await page.waitForTimeout(400)
    await shot('demo-02-s1-expanded-and-interrupted-worker')

    // ---- Shot 8 & 9: Click Stage 2A -> "引用回主对话" compact strip -> inline edit -> close last Explorer tab auto-collapses ----
    await page
      .getByRole('button', { name: /Stage 2A: B3 WorkingMark/ })
      .first()
      .click()
    await page.waitForTimeout(250)
    await page.getByTestId('workers-panel').getByRole('button', { name: '引用回主对话' }).click()
    await page.getByTestId('composer-quote-row').first().waitFor({ timeout: 5_000 })
    await page.waitForTimeout(250)
    await shot('demo-08-composer-quote-strip')

    await page.getByTestId('composer-quote-row').first().locator('button').first().click()
    await page.getByTestId('composer-quote-editor').first().waitFor({ timeout: 5_000 })
    await page.waitForTimeout(250)
    await shot('demo-09-composer-quote-editing')

    // Finish editing & verify closing the last Explorer tab auto-collapses the right Explorer pane!
    await page.getByTestId('composer-quote-editor').getByRole('button', { name: '完成' }).click()
    await page.getByTestId('explorer').getByRole('button', { name: '关闭' }).first().click()
    await page.getByTestId('explorer').waitFor({ state: 'detached', timeout: 5_000 })
    await page.waitForTimeout(250)

    // ---- Shot 3: Scenario 2 live 6 concurrent + 1 pending approval + Live Activity Pill expanded ----
    await page.getByText('2. 高并发实时协作').first().click()
    await page.getByTestId('work-tracks').waitFor({ timeout: 10_000 })
    await page.getByTestId('work-tracks-workers-toggle').click()
    await page.getByTestId('workers-board').waitFor({ timeout: 10_000 })
    await page.getByTestId('session-inspector-trigger').click()
    await page.getByTestId('session-inspector').waitFor({ timeout: 10_000 })
    await page.waitForTimeout(400)
    await shot('demo-03-s2-live-concurrent-and-approval')
    await page.getByTestId('session-inspector-trigger').click()

    // ---- Shot 4: Scenario 3 ownership contrast (user-initiated Apply vs agent-managed Merged) ----
    await page.getByText('3. Worktree 归属对照').first().click()
    await page.getByTestId('orchestration-run-row').first().waitFor({ timeout: 10_000 })
    await page.getByTestId('session-inspector-trigger').click()
    await page.getByTestId('session-inspector').waitFor({ timeout: 10_000 })
    await page.waitForTimeout(600)
    await shot('demo-04-s3-ownership-contrast')
    await page.getByTestId('session-inspector-trigger').click()

    // ---- Shot 5: Scenario 4 legacy timeline fallback (zero English leakage, preserved parentheses, stripped gateway) ----
    await page.getByText('4. 历史旧记录零迁移兼容验证').first().click()
    await page.getByTestId('orchestration-run-row').first().waitFor({ timeout: 10_000 })
    await page.getByTestId('orchestration-run-row').first().locator('button').first().click()
    await page.getByTestId('orchestration-delivery').first().waitFor({ timeout: 10_000 })
    await page.waitForTimeout(300)
    await shot('demo-05-s4-legacy-compat')

    // ---- Shot 6: Global Needs you (Decisions) page — shows ONLY real approval + user worktree + interrupted (0 ghost agent worktrees!) ----
    await page
      .getByRole('button', { name: /待你处理|Needs you/i })
      .first()
      .click()
    await page.getByTestId('decisions-page').waitFor({ timeout: 10_000 })
    await page.waitForTimeout(300)
    await shot('demo-06-decisions-inbox')

    // ---- Verify clicking "允许" in Scenario 2 NEVER pops a bogus pending-inbox-banner while 5 siblings still run ----
    await page.getByText('2. 高并发实时协作').first().click()
    await page.getByRole('button', { name: '允许', exact: true }).first().click()
    await page.waitForTimeout(1000)
    if ((await page.getByTestId('pending-inbox-banner').count()) > 0) {
      throw new Error('pending-inbox-banner must not appear while cohort siblings are still running')
    }
    await shot('demo-07-after-approval-clean')

    if (errors.length) {
      throw new Error(`Console/page errors detected:\n${errors.join('\n')}`)
    }
    console.log('demo-orchestration-v2 capture: ALL 9 SHOTS PASSED WITH 0 ERRORS')
  } catch (err) {
    await page.screenshot({ path: join(shotsDir, 'demo-debug-failure.png') }).catch(() => {})
    console.error('Captured failure screenshot:', join(shotsDir, 'demo-debug-failure.png'))
    if (errors.length) console.error('Page errors:', errors.join('\n'))
    throw err
  } finally {
    await cleanup()
  }
} else {
  // Interactive live mode: open Scenario 1 cleanly, close default right Explorer so pinned Summary shines, and stay running.
  await page
    .getByText('1. 重度两阶段协作')
    .first()
    .waitFor({ timeout: 15_000 })
    .catch(() => {})
  await page
    .getByText('1. 重度两阶段协作')
    .first()
    .click()
    .catch(() => {})
  await page
    .getByRole('button', { name: '切换资源面板' })
    .or(page.getByRole('button', { name: 'Toggle explorer' }))
    .first()
    .click()
    .catch(() => {})
  await page
    .getByTestId('orchestration-run-row')
    .first()
    .waitFor({ timeout: 10_000 })
    .catch(() => {})
  // Bring the interactive demo window visibly to the foreground on macOS.
  await app
    .evaluate(({ BrowserWindow, app: electronApp }) => {
      electronApp.dock?.show()
      const w = BrowserWindow.getAllWindows()[0]
      if (w) {
        w.setOpacity(1)
        w.setIgnoreMouseEvents(false)
        w.center()
        w.show()
        w.moveTop()
        w.focus()
      }
      electronApp.focus({ steal: true })
    })
    .catch(() => {})
  console.log('\n==============================================================')
  console.log('Aries Multi-Agent Orchestration V2 交互演示窗口已就绪！')
  console.log(`隔离演示目录: ${root} (不会触碰你的真实 ~/.aries)`)
  console.log('左侧 4 个场景可自由切换体验：')
  console.log('  1. 重度两阶段协作（8 子任务 · 折叠条 · 诚实中断 · 自动已合并 + 清理已完成）')
  console.log('  2. 高并发实时协作（6 个真实运行中进程 + 1 个真实审批卡片 + 底部后台协作胶囊）')
  console.log('  3. Worktree 归属对照（人工派发可真实预览 Diff 与合入 vs 主 Agent 自动已合并）')
  console.log('  4. 历史旧记录零迁移兼容（无 V2 元数据，完整保留括号与去网关前缀）')
  console.log('==============================================================\n')

  const stop = async () => {
    await cleanup()
    process.exit(0)
  }
  process.on('SIGINT', stop)
  process.on('SIGTERM', stop)
  app.on('close', () => void stop())
}
