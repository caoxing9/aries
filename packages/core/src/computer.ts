// Computer use: a call to Cua Driver (the `cua-driver` MCP server the
// service gives every session while computer use is on) or to OpenSkydive
// (`openskydive`, for web pages where the user chose it), as the
// conversation shows it: what it did, and in which app.

import { t } from './i18n'

type Json = Record<string, unknown>

/**
 * The driver's tool a call made, by the names each CLI gives it: Claude Code's
 * plugin server (`mcp__plugin_aries-computer_cua-driver__click`) or a server
 * of the user's own (`mcp__cua-driver__click`), Codex's `cua-driver.click`.
 */
export function computerTool(name: string): string | null {
  const m = /(?:^|__|_)(?:cua-driver|openskydive)(?:__|\.)([a-z_]+)$/.exec(name)
  return m ? m[1] : null
}

/** The app a call acts in, as its input names it. */
export function computerApp(input: unknown): string {
  if (!input || typeof input !== 'object') return ''
  const at = input as Json
  for (const key of ['app', 'app_name', 'appName', 'bundle_id', 'name']) {
    const v = at[key]
    if (typeof v === 'string' && v.trim()) return v.trim()
  }
  return ''
}

/** What a call of the driver does, as a verb for its row. */
export function computerVerb(tool: string): string {
  switch (tool) {
    case 'click':
    case 'double_click':
    case 'right_click':
    case 'browser_click':
      return t('Click')
    case 'type_text':
    case 'type':
    case 'set_value':
    case 'browser_type':
      return t('Type text')
    case 'press_key':
    case 'hotkey':
    case 'key':
      return t('Press keys')
    case 'scroll':
      return t('Scroll')
    case 'drag':
      return t('Drag')
    case 'launch_app':
    case 'open':
      return t('Open app')
    case 'list_apps':
      return t('List apps')
    case 'list_windows':
      return t('List windows')
    case 'get_window_state':
    case 'get_accessibility_tree':
    case 'get_desktop_state':
    case 'get_browser_state':
    case 'zoom':
    case 'verify_state':
    case 'observe':
    case 'find':
      return t('Look at screen')
    case 'browser_navigate':
      return t('Open page')
    default:
      return t('Computer use')
  }
}
