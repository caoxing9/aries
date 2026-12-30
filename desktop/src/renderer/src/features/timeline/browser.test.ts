import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { Agent } from '@aries/core/model'
import { useApp } from '@/store/app'
import { closeExplorerTab, panelOfTab, showExplorerTab, useLayout } from '@/store/layout'
import { selectActiveBrowserTabs } from '../Explorer'
import { invokeWebView, nextBrowserNavState } from './Panels'
import {
  addNote,
  addQuote,
  artifactsKey,
  BROWSER_PANEL,
  browserNavigated,
  newBrowserTab,
  openInBrowser,
  resetBrowserNav,
  resetSavedBrowsersCache,
  setAllTurnsOpen,
  setFold,
  setTurnOpen,
  toggleThought,
  toggleTool,
  toggleBrowser,
  useTimelineUi,
} from './store'

const layout = () => useLayout.getState()
const browsers = () => useTimelineUi.getState().browsers
const browserTabs = () => layout().explorerTabs.filter((tab) => panelOfTab(tab) === BROWSER_PANEL)

describe('browser tabs', () => {
  beforeEach(() => {
    resetSavedBrowsersCache()
    useLayout.setState({ explorerOpen: false, explorerTabs: [], explorerTab: null, right: null })
    useTimelineUi.setState({
      browsers: {},
      lastBrowser: null,
      folds: {},
      turnFolds: {},
      openTools: {},
      openThoughts: {},
      artifacts: {},
      previews: {},
      notes: {},
      quotes: {},
    })
  })

  it('opens a link in a new browser tab when there is none, then in the one shown', () => {
    openInBrowser('https://a.example/')
    expect(browserTabs()).toHaveLength(1)
    const [first] = browserTabs()
    expect(layout().explorerTab).toBe(first)
    expect(browsers()[first!]?.source).toBe('https://a.example/')

    openInBrowser('https://b.example/')
    expect(browserTabs()).toEqual([first])
    expect(browsers()[first!]?.source).toBe('https://b.example/')
  })

  it('keeps each tab its own page', () => {
    openInBrowser('https://a.example/')
    newBrowserTab()
    const [a, b] = browserTabs()
    expect(layout().explorerTab).toBe(b)
    openInBrowser('https://b.example/')
    expect(browsers()[a!]?.source).toBe('https://a.example/')
    expect(browsers()[b!]?.source).toBe('https://b.example/')

    browserNavigated(a!, { title: 'A' })
    expect(browsers()[a!]?.title).toBe('A')
    expect(browsers()[b!]?.title).toBe('')
  })

  it('opens a link in the browser tab shown last when another panel is shown', () => {
    openInBrowser('https://a.example/')
    newBrowserTab()
    const [a, b] = browserTabs()
    showExplorerTab(a!)
    showExplorerTab('changes')
    openInBrowser('https://c.example/')
    expect(layout().explorerTab).toBe(a)
    expect(browsers()[a!]?.source).toBe('https://c.example/')
    expect(browsers()[b!]).toBeUndefined()
  })

  it('opens a new tab for a page’s new window, in the background when asked', () => {
    openInBrowser('https://a.example/')
    const [a] = browserTabs()
    openInBrowser('https://new.example/', { newTab: true, background: true })
    expect(browserTabs()).toHaveLength(2)
    expect(layout().explorerTab).toBe(a)
    openInBrowser('https://front.example/', { newTab: true })
    expect(browserTabs()).toHaveLength(3)
    expect(browsers()[layout().explorerTab!]?.source).toBe('https://front.example/')
  })

  it('lets a closed tab’s page go', () => {
    openInBrowser('https://a.example/')
    const [a] = browserTabs()
    closeExplorerTab(a!)
    expect(browsers()[a!]).toBeUndefined()
    expect(useTimelineUi.getState().lastBrowser).toBeNull()
  })

  it('⇧⌘B closes the browser tab shown, else shows the last one or a new one', () => {
    toggleBrowser()
    expect(browserTabs()).toHaveLength(1)
    const [a] = browserTabs()
    expect(layout().explorerTab).toBe(a)

    showExplorerTab('changes')
    toggleBrowser()
    expect(layout().explorerTab).toBe(a)

    toggleBrowser()
    expect(browserTabs()).toEqual([])
  })

  it('still knows the tab of a layout from before tabs (`browser`)', () => {
    showExplorerTab(BROWSER_PANEL)
    openInBrowser('https://a.example/')
    expect(browserTabs()).toEqual([BROWSER_PANEL])
    expect(browsers()[BROWSER_PANEL]?.source).toBe('https://a.example/')
  })

  it('deduplicates browserNavigated updates when loading/title changes without URL change', () => {
    const store = new Map<string, string>()
    const setItem = vi.fn((k: string, v: string) => {
      store.set(k, v)
    })
    const prevStorage = globalThis.localStorage
    Object.defineProperty(globalThis, 'localStorage', {
      configurable: true,
      value: {
        getItem: (k: string) => store.get(k) ?? null,
        setItem,
        removeItem: (k: string) => store.delete(k),
      },
    })
    try {
      openInBrowser('https://a.example/')
      const [tab] = browserTabs()
      const callsAfterOpen = setItem.mock.calls.length
      browserNavigated(tab!, { loading: true })
      browserNavigated(tab!, { loading: false, title: 'Example' })
      browserNavigated(tab!, { title: 'Example' })
      expect(setItem.mock.calls.length).toBe(callsAfterOpen)
    } finally {
      Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: prevStorage })
    }
  })

  it('keeps at most 2 active browser tabs in LRU order for Explorer WebView suspension', () => {
    let recent: string[] = []
    recent = selectActiveBrowserTabs(['browser:1'], 'browser:1', recent, 2)
    expect(recent).toEqual(['browser:1'])
    recent = selectActiveBrowserTabs(['browser:1', 'browser:2'], 'browser:2', recent, 2)
    expect(recent).toEqual(['browser:2', 'browser:1'])
    recent = selectActiveBrowserTabs(['browser:1', 'browser:2', 'browser:3'], 'browser:3', recent, 2)
    expect(recent).toEqual(['browser:3', 'browser:2'])
    recent = selectActiveBrowserTabs(['browser:1', 'browser:2', 'browser:3'], 'browser:1', recent, 2)
    expect(recent).toEqual(['browser:1', 'browser:3'])
    recent = selectActiveBrowserTabs(['browser:1', 'browser:2'], null, recent, 2)
    expect(recent).toEqual(['browser:1'])
  })

  it('prunes per-agent timeline UI slices when agents disappear and deletes closed tool/thought flags', () => {
    const mk = (id: string): Agent => ({
      id,
      provider: 'claude',
      cwd: '/repo',
      title: id,
      status: 'idle',
      archived: false,
      pinned: false,
      requiresAttention: false,
      createdAt: '2026-01-01T00:00:00Z',
      updatedAt: '2026-01-01T00:00:00Z',
      lastUserMessageAt: '2026-01-01T00:00:00Z',
      modes: [],
      pending: [],
    })
    useApp.setState({ agents: { a1: mk('a1'), a2: mk('a2') } })
    setFold('a1', 'g1', true)
    setFold('a2', 'g2', true)
    setTurnOpen('a1', 'turn', false)
    setAllTurnsOpen('a2', false)
    setTurnOpen('a2', 'turn', true)
    expect(useTimelineUi.getState().turnFolds.a1).toEqual({ defaultOpen: true, overrides: { turn: false } })
    expect(useTimelineUi.getState().turnFolds.a2).toEqual({ defaultOpen: false, overrides: { turn: true } })
    setAllTurnsOpen('a2', true)
    addNote('a1', { quote: 'q', comment: 'c', draft: false })
    addQuote('a1', { source: 'a.ts', text: 'hello' })
    useTimelineUi.setState((s) => ({
      artifacts: {
        ...s.artifacts,
        [artifactsKey('a1', false)]: [],
        [artifactsKey('a1', true)]: [],
        [artifactsKey('a2', false)]: [],
      },
      previews: {
        ...s.previews,
        a1: { path: '/a', name: 'a', folder: '', extension: '', kind: 'document', size: 1, modified: 0 },
        a2: { path: '/b', name: 'b', folder: '', extension: '', kind: 'document', size: 1, modified: 0 },
      },
    }))
    toggleTool('call-1')
    expect(useTimelineUi.getState().openTools['call-1']).toBe(true)
    toggleTool('call-1')
    expect('call-1' in useTimelineUi.getState().openTools).toBe(false)
    toggleThought('thought-1')
    expect(useTimelineUi.getState().openThoughts['thought-1']).toBe(true)
    toggleThought('thought-1')
    expect('thought-1' in useTimelineUi.getState().openThoughts).toBe(false)

    useApp.setState({ agents: { a2: mk('a2') } })
    const st = useTimelineUi.getState()
    expect(st.folds.a1).toBeUndefined()
    expect(st.folds.a2).toEqual({ g2: true })
    expect(st.turnFolds.a1).toBeUndefined()
    expect(st.turnFolds.a2).toEqual({ defaultOpen: true, overrides: {} })
    expect(st.previews.a1).toBeUndefined()
    expect(st.previews.a2).toBeDefined()
    expect(st.artifacts[artifactsKey('a1', false)]).toBeUndefined()
    expect(st.artifacts[artifactsKey('a1', true)]).toBeUndefined()
    expect(st.artifacts[artifactsKey('a2', false)]).toBeDefined()
    expect(st.notes.a1).toBeUndefined()
    expect(Object.values(st.quotes).some((q) => q.agentId === 'a1')).toBe(false)
  })

  it('tracks monotonic navSeq across LRU suspend/remount, resets nav flags on unmount, and guards pre-dom-ready WebView calls', () => {
    openInBrowser('https://a.example/')
    const [tab] = browserTabs()
    const firstSeq = browsers()[tab!]!.navSeq
    expect(firstSeq).toBeGreaterThan(0)

    browserNavigated(tab!, { url: 'https://b.example/', canBack: true, canForward: true, loading: true })
    resetBrowserNav(tab!)
    const suspended = browsers()[tab!]!
    expect(suspended.canBack).toBe(false)
    expect(suspended.canForward).toBe(false)
    expect(suspended.loading).toBe(false)
    expect(suspended.url).toBe('https://b.example/')
    expect(suspended.source).toBe('https://a.example/')

    const remountedNav = { src: suspended.url || suspended.source, seq: suspended.navSeq }
    expect(remountedNav).toEqual({ src: 'https://b.example/', seq: firstSeq })

    openInBrowser('https://a.example/', { tab: tab! })
    const afterReopen = browsers()[tab!]!
    expect(afterReopen.navSeq).toBeGreaterThan(firstSeq)
    expect(nextBrowserNavState(remountedNav, afterReopen)).toEqual({
      src: 'https://a.example/',
      seq: afterReopen.navSeq,
    })

    closeExplorerTab(tab!)
    resetBrowserNav(tab!)
    expect(browsers()[tab!]).toBeUndefined()

    const preReadyView = {
      goBack: () => {
        throw new Error('The WebView must be attached to the DOM and the dom-ready event emitted')
      },
      goForward: () => {
        throw new Error('not ready')
      },
      reload: () => {
        throw new Error('not ready')
      },
    } as never
    expect(() => invokeWebView(preReadyView, (v) => v.goBack())).not.toThrow()
    expect(() => invokeWebView(preReadyView, (v) => v.goForward())).not.toThrow()
    expect(() => invokeWebView(preReadyView, (v) => v.reload())).not.toThrow()
  })
})
