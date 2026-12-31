import { beforeEach, describe, expect, it } from 'vitest'
import { closeExplorerTab, moveProject, showExplorerTab, useLayout } from './layout'

describe('layout explorer tabs', () => {
  beforeEach(() => {
    useLayout.setState({
      explorerOpen: false,
      explorerTabs: [],
      explorerTab: null,
      right: null,
    })
  })

  it('opens tabs in order, avoids duplicates, and reveals neighbour on close', () => {
    showExplorerTab('changes')
    showExplorerTab('files')
    expect(useLayout.getState().explorerOpen).toBe(true)
    expect(useLayout.getState().explorerTabs).toEqual(['changes', 'files'])
    expect(useLayout.getState().explorerTab).toBe('files')

    showExplorerTab('changes')
    expect(useLayout.getState().explorerTabs).toEqual(['changes', 'files'])
    expect(useLayout.getState().explorerTab).toBe('changes')

    closeExplorerTab('changes')
    expect(useLayout.getState().explorerOpen).toBe(true)
    expect(useLayout.getState().explorerTabs).toEqual(['files'])
    expect(useLayout.getState().explorerTab).toBe('files')

    closeExplorerTab('files')
    expect(useLayout.getState().explorerTabs).toEqual([])
    expect(useLayout.getState().explorerTab).toBeNull()
    expect(useLayout.getState().explorerOpen).toBe(false)
  })
})

describe('project order', () => {
  it("a drag among this computer's projects keeps the places of another computer's", () => {
    useLayout.setState({ projectOrder: ['theirs-2', 'a', 'theirs-1', 'b'] })
    moveProject(['a', 'b'], 'b', 0)
    expect(useLayout.getState().projectOrder).toEqual(['b', 'a', 'theirs-2', 'theirs-1'])
  })
})
