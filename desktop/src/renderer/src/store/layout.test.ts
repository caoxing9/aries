import { beforeEach, describe, expect, it } from 'vitest'
import { showExplorerTab, toggleExplorerTab, useLayout } from './layout'

describe('layout explorer summary tab helpers', () => {
  beforeEach(() => {
    useLayout.setState({
      explorerOpen: false,
      explorerTabs: [],
      explorerTab: null,
      right: null,
    })
  })

  it('prepends Summary when opened alongside existing tabs and switches cleanly', () => {
    showExplorerTab('changes')
    showExplorerTab('files')
    expect(useLayout.getState().explorerTabs).toEqual(['changes', 'files'])
    expect(useLayout.getState().explorerTab).toBe('files')

    toggleExplorerTab('summary', { prepend: true, collapseWhenEmpty: true })
    expect(useLayout.getState().explorerOpen).toBe(true)
    expect(useLayout.getState().explorerTabs).toEqual(['summary', 'changes', 'files'])
    expect(useLayout.getState().explorerTab).toBe('summary')

    // Switching to another tab keeps Summary open in the strip.
    showExplorerTab('changes')
    expect(useLayout.getState().explorerTabs).toEqual(['summary', 'changes', 'files'])
    expect(useLayout.getState().explorerTab).toBe('changes')

    // Toggling Summary while on another tab focuses Summary without duplicating it.
    toggleExplorerTab('summary', { prepend: true, collapseWhenEmpty: true })
    expect(useLayout.getState().explorerTabs).toEqual(['summary', 'changes', 'files'])
    expect(useLayout.getState().explorerTab).toBe('summary')

    // Toggling Summary while active closes it and reveals the neighbour, keeping Explorer open.
    toggleExplorerTab('summary', { prepend: true, collapseWhenEmpty: true })
    expect(useLayout.getState().explorerOpen).toBe(true)
    expect(useLayout.getState().explorerTabs).toEqual(['changes', 'files'])
    expect(useLayout.getState().explorerTab).toBe('changes')
  })

  it('collapses Explorer when closing Summary if it was the only open tab', () => {
    toggleExplorerTab('summary', { prepend: true, collapseWhenEmpty: true })
    expect(useLayout.getState().explorerOpen).toBe(true)
    expect(useLayout.getState().explorerTabs).toEqual(['summary'])
    expect(useLayout.getState().explorerTab).toBe('summary')

    toggleExplorerTab('summary', { prepend: true, collapseWhenEmpty: true })
    expect(useLayout.getState().explorerOpen).toBe(false)
    expect(useLayout.getState().explorerTabs).toEqual([])
    expect(useLayout.getState().explorerTab).toBeNull()
  })
})
