import { describe, expect, it, vi } from 'vitest'

vi.mock('electron', () => ({
  app: {},
  BrowserWindow: class {},
  ipcMain: { on: () => {}, handle: () => {} },
  nativeImage: {},
  nativeTheme: {},
  screen: {},
}))

const { placeDock } = await import('./grantDock')

const area = { x: 0, y: 25, width: 1440, height: 875 }

describe('placeDock', () => {
  it('goes under the window when there is room, hiding none of the list', () => {
    const { side, bounds } = placeDock({ x: 300, y: 100, width: 700, height: 500 }, area)
    expect(side).toBe('below')
    expect(bounds.y).toBeGreaterThanOrEqual(600)
  })

  it('goes beside a window that reaches the bottom of the screen', () => {
    const right = placeDock({ x: 100, y: 60, width: 700, height: 830 }, area)
    expect(right.side).toBe('right')
    expect(right.bounds.x).toBeGreaterThanOrEqual(800)
    const left = placeDock({ x: 700, y: 60, width: 700, height: 830 }, area)
    expect(left.side).toBe('left')
    expect(left.bounds.x + left.bounds.width).toBeLessThanOrEqual(700)
  })

  it('stays inside a window that fills the screen', () => {
    expect(placeDock({ x: 0, y: 25, width: 1440, height: 875 }, area).side).toBe('inside')
  })
})
