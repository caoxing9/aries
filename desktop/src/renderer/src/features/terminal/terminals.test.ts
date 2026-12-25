import { afterEach, describe, expect, it, vi } from 'vitest'
import type { Workspace } from '@aries/core/model'
import { client, useApp } from '@/store/app'
import { useLayout } from '@/store/layout'
import { usePanes } from '../tabs/store'
import {
  closeFile,
  fileKey,
  fileOp,
  FILES_PANEL,
  isDirty,
  markFileDirty,
  refreshFile,
  refreshSoon,
  registerDraftBinding,
  saveFile,
  useFiles,
} from './files'
import { ROOT } from './paths'
import { TerminalWriteBatcher } from './terminals'

describe('TerminalWriteBatcher', () => {
  it('batches multiple PTY chunks per animation frame and clears stale output on reset', () => {
    const frames: (() => void)[] = []
    let nextId = 1
    const batcher = new TerminalWriteBatcher(
      (cb) => {
        frames.push(cb)
        return nextId++
      },
      () => {},
      () => false,
    )
    const writes: [string, boolean][] = []
    batcher.attach('t1', { write: (data, reset) => writes.push([data, reset]) }, true)

    batcher.enqueue('t1', 'hel', false)
    batcher.enqueue('t1', 'lo ', false)
    batcher.enqueue('t1', 'world', false)
    expect(frames).toHaveLength(1)
    expect(writes).toHaveLength(0)

    frames.shift()!()
    expect(writes).toEqual([['hello world', false]])

    batcher.enqueue('t1', 'stale', false)
    batcher.enqueue('t1', 'fresh', true)
    frames.shift()!()
    expect(writes).toEqual([
      ['hello world', false],
      ['fresh', true],
    ])
  })

  it('buffers writes for inactive tabs under the cap and flushes intact once activated', () => {
    const frames: (() => void)[] = []
    let nextId = 1
    const resyncs: string[] = []
    const batcher = new TerminalWriteBatcher(
      (cb) => {
        frames.push(cb)
        return nextId++
      },
      () => {},
      () => false,
      12,
      (id) => resyncs.push(id),
    )
    const writes: [string, boolean][] = []
    batcher.attach('t2', { write: (data, reset) => writes.push([data, reset]) }, false)

    batcher.enqueue('t2', '123456', false)
    batcher.enqueue('t2', '789012', false)
    expect(frames).toHaveLength(0)
    expect(writes).toHaveLength(0)
    expect(batcher.isOverflowed('t2')).toBe(false)

    batcher.setActive('t2', true)
    expect(resyncs).toEqual([])
    expect(frames).toHaveLength(1)
    frames.shift()!()
    expect(writes).toEqual([['123456789012', false]])
  })

  it('marks overflow without slicing mid-escape and triggers clean full-snapshot resync on activation or visibility', () => {
    const frames: (() => void)[] = []
    let nextId = 1
    let hidden = false
    const resyncs: string[] = []
    const batcher = new TerminalWriteBatcher(
      (cb) => {
        frames.push(cb)
        return nextId++
      },
      () => {},
      () => hidden,
      10,
      (id) => resyncs.push(id),
    )
    const writes: [string, boolean][] = []
    batcher.attach('t-over', { write: (data, reset) => writes.push([data, reset]) }, false)

    batcher.enqueue('t-over', '\x1b[38;2;255', false)
    batcher.enqueue('t-over', ';0;0m😀', false)
    expect(batcher.isOverflowed('t-over')).toBe(true)
    expect(frames).toHaveLength(0)

    batcher.enqueue('t-over', 'ignored-stale', false)
    hidden = true
    batcher.setActive('t-over', true)
    expect(resyncs).toEqual([])

    hidden = false
    batcher.onVisible()
    expect(resyncs).toEqual(['t-over'])
    expect(frames).toHaveLength(0)

    batcher.onVisible()
    expect(resyncs).toEqual(['t-over'])

    batcher.enqueue('t-over', 'pre-snapshot-live', false)
    expect(frames).toHaveLength(0)
    expect(writes).toEqual([])

    batcher.enqueue('t-over', 'clean-snapshot', true)
    expect(batcher.isOverflowed('t-over')).toBe(false)
    batcher.enqueue('t-over', '+live', false)
    expect(frames).toHaveLength(1)
    frames.shift()!()
    expect(writes).toEqual([['clean-snapshot+live', true]])

    hidden = true
    batcher.enqueue('t-over', '0123456789overflow', false)
    expect(batcher.isOverflowed('t-over')).toBe(true)
    hidden = false
    batcher.onVisible()
    expect(resyncs).toEqual(['t-over', 't-over'])

    batcher.resyncFailed('t-over')
    batcher.onVisible()
    expect(resyncs).toEqual(['t-over', 't-over', 't-over'])
  })
})

describe('files dirty tracking, single-fetch refresh, and visibility gating', () => {
  afterEach(() => {
    vi.restoreAllMocks()
    vi.useRealTimers()
  })

  it('tracks dirty boolean without stringifying on every keystroke and reads draft on save', async () => {
    const cwd = '/repo'
    const path = 'src/a.ts'
    const key = fileKey(cwd, path)
    useFiles.setState({
      files: {
        [key]: {
          path,
          status: 'ready',
          kind: 'text',
          saved: 'initial',
          draft: 'initial',
          dirty: false,
          modifiedAt: 'm1',
          size: 7,
          saving: false,
          conflict: false,
          version: 1,
        },
      },
      tabs: { [cwd]: [path] },
    })

    let liveText = 'initial'
    const unregister = registerDraftBinding(key, {
      read: () => liveText,
      onSaved: (content) => liveText !== content,
    })
    const request = vi.spyOn(client, 'request').mockResolvedValue({
      result: { status: 'written', modifiedAt: 'm2' },
    })
    try {
      liveText = 'edited'
      markFileDirty(cwd, path, true)
      expect(isDirty(useFiles.getState().files[key])).toBe(true)
      expect(useFiles.getState().files[key].draft).toBe('initial')

      await saveFile(cwd, path)
      expect(request).toHaveBeenCalledWith(
        'fs.file.write.request',
        expect.objectContaining({ cwd, path, content: 'edited' }),
      )
      expect(isDirty(useFiles.getState().files[key])).toBe(false)
      expect(useFiles.getState().files[key].saved).toBe('edited')
    } finally {
      unregister()
      closeFile(cwd, path)
    }
  })

  it('reuses readText response inside refreshFile without double-fetching and gates refreshSoon on visibility', async () => {
    vi.useFakeTimers()
    const cwd = '/repo-vis'
    const path = 'src/b.ts'
    const key = fileKey(cwd, path)
    const ws: Workspace = {
      id: 'ws-vis',
      projectId: 'p1',
      projectName: 'repo',
      projectRoot: cwd,
      name: 'main',
      kind: 'directory',
      status: '',
      directory: cwd,
      additions: 0,
      deletions: 0,
      activityAt: '2026-01-01T00:00:00Z',
      pinned: false,
      archiving: false,
      labels: [],
      scripts: [],
    }
    useApp.setState({ workspaces: { [ws.id]: ws }, view: { kind: 'workspace', workspaceId: ws.id } })
    useLayout.setState({ explorerOpen: false, explorerTab: null, right: null })
    usePanes.setState({ shown: {} })
    useFiles.setState({
      listings: { [cwd]: { [ROOT]: { entries: [], loading: false } } },
      tabs: { [cwd]: [path] },
      files: {
        [key]: {
          path,
          status: 'ready',
          kind: 'text',
          saved: 'old',
          draft: 'old',
          dirty: false,
          modifiedAt: 'm1',
          size: 3,
          saving: false,
          conflict: false,
          version: 1,
        },
      },
    })

    const request = vi.spyOn(client, 'request').mockResolvedValue({
      file: { encoding: 'utf-8', content: 'updated', modifiedAt: 'm2', size: 7 },
    })

    refreshSoon(cwd)
    vi.advanceTimersByTime(500)
    expect(request).not.toHaveBeenCalled()

    await refreshFile(cwd, path)
    expect(request).toHaveBeenCalledTimes(1)
    expect(useFiles.getState().files[key].saved).toBe('updated')
    expect(useFiles.getState().files[key].version).toBe(2)

    useLayout.setState({ explorerOpen: true, explorerTab: FILES_PANEL, right: FILES_PANEL })
    await Promise.resolve()
    expect(request).toHaveBeenCalledWith('file_explorer_request', { cwd, path: ROOT, mode: 'list' })
    closeFile(cwd, path)
  })

  it('flushes deferred staleFiles and staleTrees when switching active workspace via useApp.view', async () => {
    vi.useFakeTimers()
    const cwdA = '/repo-ws-a'
    const cwdB = '/repo-ws-b'
    const pathB = 'src/switched.ts'
    const keyB = fileKey(cwdB, pathB)
    const mkWs = (id: string, directory: string): Workspace => ({
      id,
      projectId: 'p1',
      projectName: id,
      projectRoot: directory,
      name: 'main',
      kind: 'directory',
      status: '',
      directory,
      additions: 0,
      deletions: 0,
      activityAt: '2026-01-01T00:00:00Z',
      pinned: false,
      archiving: false,
      labels: [],
      scripts: [],
    })
    const wsA = mkWs('ws-a', cwdA)
    const wsB = mkWs('ws-b', cwdB)
    useApp.setState({ workspaces: { [wsA.id]: wsA, [wsB.id]: wsB }, view: { kind: 'page', page: 'settings' } })
    useLayout.setState({ explorerOpen: true, explorerTab: FILES_PANEL, right: FILES_PANEL })
    usePanes.setState({ shown: { [cwdB]: { kind: 'file', path: pathB } } })
    useFiles.setState({
      listings: { [cwdB]: { [ROOT]: { entries: [], loading: false } } },
      tabs: { [cwdB]: [pathB] },
      files: {
        [keyB]: {
          path: pathB,
          status: 'ready',
          kind: 'text',
          saved: 'before',
          draft: 'before',
          dirty: false,
          modifiedAt: 'm1',
          size: 6,
          saving: false,
          conflict: false,
          version: 1,
        },
      },
    })

    const request = vi.spyOn(client, 'request').mockImplementation(async (_method, body) => {
      const req = body as Record<string, unknown>
      if (req.mode === 'list') return { directory: { entries: [] } }
      return { file: { encoding: 'utf-8', content: 'after-switch', modifiedAt: 'm2', size: 12 } }
    })

    refreshSoon(cwdB)
    vi.advanceTimersByTime(500)
    expect(request).not.toHaveBeenCalled()

    useApp.setState({ view: { kind: 'workspace', workspaceId: wsB.id } })
    await Promise.resolve()
    await Promise.resolve()

    expect(request).toHaveBeenCalledWith('file_explorer_request', { cwd: cwdB, path: ROOT, mode: 'list' })
    expect(request).toHaveBeenCalledWith(
      'file_explorer_request',
      expect.objectContaining({ cwd: cwdB, path: pathB, mode: 'file' }),
    )
    expect(useFiles.getState().files[keyB].saved).toBe('after-switch')
    expect(useFiles.getState().files[keyB].draft).toBe('after-switch')

    request.mockClear()
    useApp.setState({ view: { kind: 'workspace', workspaceId: wsA.id } })
    refreshSoon(cwdB)
    vi.advanceTimersByTime(500)
    expect(request).not.toHaveBeenCalled()

    useApp.setState({ view: { kind: 'workspace', workspaceId: wsB.id } })
    await Promise.resolve()
    expect(request).toHaveBeenCalledWith('file_explorer_request', { cwd: cwdB, path: ROOT, mode: 'list' })
    closeFile(cwdB, pathB)
  })

  it('clears stale draftBindings on applyTextFile so renaming a reloaded file does not revert its content', async () => {
    const cwd = '/repo-rename'
    const oldPath = 'src/old.ts'
    const newPath = 'src/new.ts'
    const oldKey = fileKey(cwd, oldPath)
    const newKey = fileKey(cwd, newPath)
    useFiles.setState({
      listings: { [cwd]: { src: { entries: [], loading: false } } },
      tabs: { [cwd]: [oldPath] },
      files: {
        [oldKey]: {
          path: oldPath,
          status: 'ready',
          kind: 'text',
          saved: 'v1',
          draft: 'v1',
          dirty: false,
          modifiedAt: 'm1',
          size: 2,
          saving: false,
          conflict: false,
          version: 1,
        },
      },
    })

    const unregister = registerDraftBinding(oldKey, {
      read: () => 'v1',
      onSaved: () => false,
    })

    vi.spyOn(client, 'request').mockImplementation(async (method) => {
      if (method === 'file_explorer_request') {
        return { file: { encoding: 'utf-8', content: 'v2', modifiedAt: 'm2', size: 2 }, directory: { entries: [] } }
      }
      if (method === 'fs.entry.rename.request') {
        return { parentPath: 'src' }
      }
      return {}
    })

    try {
      await refreshFile(cwd, oldPath)
      expect(useFiles.getState().files[oldKey].saved).toBe('v2')
      expect(useFiles.getState().files[oldKey].draft).toBe('v2')

      await fileOp(cwd, { op: 'rename', path: oldPath, name: 'new.ts' })
      expect(useFiles.getState().files[oldKey]).toBeUndefined()
      expect(useFiles.getState().files[newKey]?.draft).toBe('v2')
      expect(useFiles.getState().files[newKey]?.saved).toBe('v2')
    } finally {
      unregister()
      closeFile(cwd, newPath)
    }
  })

  it('resets draft to saved in markFileDirty(false) so reverting edits after renaming a dirty file clears isDirty', async () => {
    const cwd = '/repo-dirty-rename'
    const oldPath = 'src/dirty.ts'
    const newPath = 'src/renamed.ts'
    const oldKey = fileKey(cwd, oldPath)
    const newKey = fileKey(cwd, newPath)
    useFiles.setState({
      listings: { [cwd]: { src: { entries: [], loading: false } } },
      tabs: { [cwd]: [oldPath] },
      files: {
        [oldKey]: {
          path: oldPath,
          status: 'ready',
          kind: 'text',
          saved: 'original',
          draft: 'original',
          dirty: false,
          modifiedAt: 'm1',
          size: 8,
          saving: false,
          conflict: false,
          version: 1,
        },
      },
    })

    let liveText = 'original'
    const unregister = registerDraftBinding(oldKey, {
      read: () => liveText,
      onSaved: () => false,
    })

    vi.spyOn(client, 'request').mockImplementation(async (method) => {
      if (method === 'fs.entry.rename.request') return { parentPath: 'src' }
      return { directory: { entries: [] } }
    })

    try {
      liveText = 'edited'
      markFileDirty(cwd, oldPath, true)
      expect(isDirty(useFiles.getState().files[oldKey])).toBe(true)

      await fileOp(cwd, { op: 'rename', path: oldPath, name: 'renamed.ts' })
      expect(useFiles.getState().files[newKey]?.draft).toBe('edited')
      expect(isDirty(useFiles.getState().files[newKey])).toBe(true)

      markFileDirty(cwd, newPath, false)
      expect(useFiles.getState().files[newKey]?.draft).toBe('original')
      expect(useFiles.getState().files[newKey]?.dirty).toBe(false)
      expect(isDirty(useFiles.getState().files[newKey])).toBe(false)
    } finally {
      unregister()
      closeFile(cwd, newPath)
    }
  })
})
