import { describe, expect, it } from 'vitest'
import { computerApp, computerTool } from './computer'
import { itemOf } from './timeline'
import { toolVerb } from './tools'

describe('computer use calls', () => {
  it('knows the driver by the name each CLI gives it', () => {
    expect(computerTool('mcp__plugin_aries-computer_cua-driver__click')).toBe('click')
    expect(computerTool('mcp__cua-driver__type_text')).toBe('type_text')
    expect(computerTool('cua-driver.list_apps')).toBe('list_apps')
    expect(computerTool('mcp__plugin_aries-computer_openskydive__act')).toBe('act')
    expect(computerTool('openskydive.observe')).toBe('observe')
    expect(computerTool('mcp__aries_browser__browser_exec')).toBeNull()
    expect(computerTool('Bash')).toBeNull()
  })

  it('names the app a call acts in', () => {
    expect(computerApp({ app: 'Safari', x: 1 })).toBe('Safari')
    expect(computerApp({ pid: 42 })).toBe('')
    expect(computerApp(undefined)).toBe('')
  })

  it('shows a call as what it did, in which app', () => {
    const item = itemOf({
      type: 'tool_call',
      callId: 'c1',
      name: 'mcp__plugin_aries-computer_cua-driver__click',
      status: 'completed',
      detail: { type: 'unknown', input: { app: 'Safari', element_token: 's1:3' } },
    })
    expect(item).toMatchObject({ kind: 'tool', detailType: 'computer', summary: 'Safari' })
    if (item?.kind !== 'tool') throw new Error('not a tool')
    expect(toolVerb(item.detailType, item.name)).toBe('Click')
    expect(toolVerb('computer', 'cua-driver.run_script')).toBe('Computer use')
    expect(toolVerb('computer', 'mcp__openskydive__observe')).toBe('Look at screen')
  })
})
