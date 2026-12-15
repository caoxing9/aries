import { beforeEach, describe, expect, it } from 'vitest'
import { closeExplorerTab, panelOfTab, showExplorerTab, useLayout } from '@/store/layout'
import { BROWSER_PANEL, browserNavigated, newBrowserTab, openInBrowser, toggleBrowser, useTimelineUi } from './store'

const layout = () => useLayout.getState()
const browsers = () => useTimelineUi.getState().browsers
const browserTabs = () => layout().explorerTabs.filter((tab) => panelOfTab(tab) === BROWSER_PANEL)

describe('browser tabs', () => {
  beforeEach(() => {
    useLayout.setState({ explorerOpen: false, explorerTabs: [], explorerTab: null, right: null })
    useTimelineUi.setState({ browsers: {}, lastBrowser: null })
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
})
