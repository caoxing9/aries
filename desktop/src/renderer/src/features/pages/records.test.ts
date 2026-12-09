import { describe, expect, it } from 'vitest'
import type { Project, Workspace } from '@aries/core/model'
import {
  dateGroup,
  importDefaults,
  importProjectsOf,
  limitWindow,
  parseDiagnostic,
  pluginOf,
  pluginStanding,
  resetsIn,
  runOf,
  scheduleOf,
  sidebarWorkspaces,
  took,
  usageOf,
} from './records'

describe('records', () => {
  it('reads a schedule', () => {
    const s = scheduleOf({
      id: 's1',
      name: '',
      prompt: 'Look',
      status: 'active',
      cadence: { type: 'cron', expression: '0 9 * * 1-5', timezone: 'UTC' },
      target: {
        type: 'new-agent',
        config: { provider: 'claude', cwd: '/Users/me/proj', isolation: 'worktree', model: 'opus' },
      },
      dailyLimit: 0,
      runsToday: 2,
      nextRunAt: '2026-12-01T01:00:00Z',
    })!
    expect(s.name).toBe('Untitled automation')
    expect(s.when).toBe('Weekdays at 9:00')
    expect(s.worktree).toBe(true)
    expect(s.target).toBe('New claude agent in proj')
    expect(s.dailyLimit).toBeUndefined()
    expect(s.timed).toBe(true)
    expect(scheduleOf({ id: 'x', cadence: { type: 'every', everyMs: 3_600_000 } })!.when).toBe('Every hour')
    expect(scheduleOf({ id: 'y' })!.when).toBe('When told')
    expect(scheduleOf({})).toBeNull()
  })

  it('reads a run and how long it took', () => {
    const run = runOf({
      id: 'r',
      startedAt: '2026-01-01T00:00:00Z',
      endedAt: '2026-01-01T00:03:05Z',
      status: 'succeeded',
      output: '  ok ',
    })!
    expect(run.output).toBe('ok')
    expect(took(run)).toBe('3m 5s')
    expect(took({ ...run, ended: undefined })).toBeUndefined()
  })

  it('reads a plugin and how it stands', () => {
    const p = pluginOf({
      id: 'gh',
      kind: 'integration',
      name: 'GitHub',
      params: [{ name: 'token', label: 'Token', secret: true }],
    })!
    expect(p.kind).toBe('integration')
    expect(pluginStanding(p).label).toBe('Needs settings')
    expect(pluginStanding({ ...p, params: [] }).label).toBe('Connected')
    expect(pluginStanding({ ...p, enabled: false }).label).toBe('Turned off')
    const plugin = pluginOf({
      id: 'rev',
      kind: 'plugin',
      requires: [{ id: 'gh', name: 'GitHub', installed: true, ready: false }],
      automations: [
        {
          id: 'triage',
          name: 'Triage',
          prompt: 'Look safely',
          orchestration: { allowOrchestration: false, maxDepth: 1, workerTimeoutSecs: 60, runTimeoutSecs: 15 },
        },
      ],
    })!
    expect(pluginStanding(plugin).label).toBe('Needs an integration')
    expect(plugin.automations[0].orchestration).toEqual({
      allowOrchestration: false,
      maxDepth: 1,
      workerTimeoutSecs: 60,
      runTimeoutSecs: 15,
    })
    expect(
      scheduleOf({
        id: 's-orch',
        orchestration: { allowOrchestration: true, maxWorkers: 2, runTimeoutSecs: 15 },
      })!.orchestration,
    ).toEqual({ allowOrchestration: true, maxWorkers: 2, runTimeoutSecs: 15 })
  })

  it('reads usage windows, used from remaining', () => {
    const [u] = usageOf({
      providers: [
        {
          providerId: 'codex',
          displayName: 'Codex',
          planLabel: 'plus',
          windows: [{ id: 'p', label: 'Session', remainingPct: 70 }],
        },
      ],
    })
    expect(u.windows[0].used).toBe(30)
    expect(resetsIn('2026-01-01T02:30:00Z', Date.parse('2026-01-01T00:00:00Z'))).toBe('Resets in 2h 30m')
    expect(resetsIn('2026-01-01T00:10:00Z', Date.parse('2026-01-01T00:00:00Z'))).toBe('Resets in 10m')
    expect(resetsIn(undefined)).toBeUndefined()
  })

  it('picks the recent new folders to import first', () => {
    const now = Date.parse('2026-02-01T00:00:00Z')
    const projects = importProjectsOf({
      projects: [
        {
          path: '/a',
          lastActivityAt: '2026-01-30T00:00:00Z',
          sessions: [{ providerId: 'claude', providerHandleId: 'h1', cwd: '/a' }],
        },
        { path: '/b', lastActivityAt: '2025-01-01T00:00:00Z' },
        { path: '/c', lastActivityAt: '2026-01-31T00:00:00Z' },
      ],
    })
    expect(projects[0].sessions[0].title).toBe('Untitled session')
    expect([...importDefaults(projects, ['/c'], now)]).toEqual(['/a'])
    expect([...importDefaults(projects, ['/a', '/c'], now)]).toEqual(['/b'])
    expect([...importDefaults(projects, ['/a', '/b', '/c'], now)]).toEqual(['/a', '/b', '/c'])
  })

  it('reads a provider diagnostic', () => {
    const d = parseDiagnostic(
      'Codex\n  Binary: /usr/local/bin/codex\n  Version: codex-cli 0.163.0\n  Files: /Users/me/.codex\n  Endpoint: its own\n  Auth: {"loggedIn":true,"authMethod":"chatgpt","email":"a@b.c","planTier":"pro_plus"}',
    )
    expect(d.version).toBe('0.163.0')
    expect(d.path).toBe('/usr/local/bin/codex')
    expect(d.login).toEqual({ signedIn: true, status: undefined, method: 'chatgpt', email: 'a@b.c', plan: 'Pro plus' })
    expect(parseDiagnostic('Claude Code\n  Not installed on this host').error).toBe('Not installed on this host')
    expect(parseDiagnostic('Claude Code\n  Binary: claude\n  Version: did not answer').version).toBeUndefined()
  })

  it('orders workspaces as the sidebar does', () => {
    const project = (id: string): Project => ({ id, name: id, rootPath: `/${id}`, kind: 'git' })
    const ws = (id: string, projectId: string, activityAt: string, pinned = false): Workspace => ({
      id,
      projectId,
      projectName: projectId,
      projectRoot: '',
      name: id,
      directory: '',
      kind: '',
      status: '',
      additions: 0,
      deletions: 0,
      activityAt,
      pinned,
      archiving: false,
      labels: [],
      scripts: [],
    })
    const order = sidebarWorkspaces(
      { a: project('a'), b: project('b') },
      {
        a1: ws('a1', 'a', '2026-01-01'),
        a2: ws('a2', 'a', '2026-01-03'),
        b1: ws('b1', 'b', '2026-01-05'),
        p: ws('p', 'a', '2026-01-02', true),
      },
    )
    expect(order.map((w) => w.id)).toEqual(['p', 'b1', 'a2', 'a1'])
  })

  it('groups dates as a list does', () => {
    const now = new Date(2026, 10, 30, 15)
    expect(dateGroup(new Date(2026, 10, 30, 1).toISOString(), now)).toBe('Today')
    expect(dateGroup(new Date(2026, 10, 29, 23).toISOString(), now)).toBe('Yesterday')
    expect(dateGroup(new Date(2026, 10, 25).toISOString(), now)).toBe('Previous 7 days')
    expect(dateGroup(new Date(2026, 10, 5).toISOString(), now)).toBe('Previous 30 days')
    expect(dateGroup(new Date(2026, 6, 5).toISOString(), now)).toBe('July')
    expect(dateGroup(new Date(2025, 6, 5).toISOString(), now)).toBe('July 2025')
    expect(dateGroup('nope', now)).toBe('Older')
  })

  it('reads plugin parameter checkable/installable/removable flags and https-only guide metadata', () => {
    const plugin = pluginOf({
      id: 'github-pr-watch',
      kind: 'plugin',
      name: 'PR Watch',
      automations: [
        {
          id: 'review',
          params: [
            {
              name: 'ocr',
              type: 'switch',
              label: 'Enable OCR',
              value: 'no',
              checkable: true,
              installable: true,
              removable: true,
              guide: {
                installLabel: 'Install ocr',
                removeLabel: 'Remove ocr',
                commands: [
                  { label: 'Install', command: 'npm install -g @alibaba-group/open-code-review', when: 'missing' },
                  { label: 'Config', command: 'ocr config provider', when: 'installed' },
                ],
                docsUrl: 'https://github.com/alibaba/open-code-review',
                docsLabel: 'Docs',
              },
            },
            {
              name: 'unsafe',
              type: 'switch',
              guide: {
                commands: [],
                docsUrl: 'javascript:alert(1)',
              },
            },
          ],
        },
      ],
    })!
    const ocr = plugin.automations[0].params[0]
    expect(ocr.checkable).toBe(true)
    expect(ocr.installable).toBe(true)
    expect(ocr.removable).toBe(true)
    expect(ocr.guide).toEqual({
      installLabel: 'Install ocr',
      removeLabel: 'Remove ocr',
      commands: [
        { label: 'Install', command: 'npm install -g @alibaba-group/open-code-review', when: 'missing' },
        { label: 'Config', command: 'ocr config provider', when: 'installed' },
      ],
      docsUrl: 'https://github.com/alibaba/open-code-review',
      docsLabel: 'Docs',
    })
    expect(plugin.automations[0].params[1].guide).toBeUndefined()
  })
})

describe('a plan window as the composer, the usage pill and the menu bar read it', () => {
  const at = Date.parse('2026-12-09T07:09:00Z')
  const claude = (windows: { id: string; label: string; used?: number; resetsAt?: string }[]) => ({
    id: 'claude',
    name: 'Claude',
    windows,
  })
  const plan = claude([
    { id: 'five_hour', label: 'Session', used: 91, resetsAt: '2026-12-09T07:09:00Z' },
    { id: 'weekly', label: 'Weekly', used: 40, resetsAt: '2026-12-12T00:00:00Z' },
  ])

  it('says how much is used and when it resets, before its reset', () => {
    expect(limitWindow(plan, 5 * 3600, at - 60_000)).toEqual({ pct: 91, resets: at })
    expect(limitWindow(plan, 7 * 86_400, at - 60_000)?.pct).toBe(40)
  })

  it('has nothing used once its reset has passed, as a reading kept from before says', () => {
    expect(limitWindow(plan, 5 * 3600, at)).toEqual({ pct: 0 })
    expect(limitWindow(plan, 5 * 3600, at + 3_600_000)).toEqual({ pct: 0 })
    // The week, not reset yet, is as it was.
    expect(limitWindow(plan, 7 * 86_400, at + 3_600_000)?.pct).toBe(40)
  })

  it('keeps a reading without a reset time, and has none of a window not read', () => {
    expect(limitWindow(claude([{ id: '5h', label: 'Session', used: 85 }]), 5 * 3600, at)).toEqual({ pct: 85 })
    expect(limitWindow(claude([{ id: 'weekly', label: 'Weekly' }]), 7 * 86_400, at)).toBeNull()
    expect(limitWindow(claude([]), 5 * 3600, at)).toBeNull()
  })
})
