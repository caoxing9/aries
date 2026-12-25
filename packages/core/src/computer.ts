import { t } from './i18n'

type Json = Record<string, unknown>

export function computerTool(name: string): string | null {
  const m = /(?:^|__|_)(?:cua-driver|openskydive)(?:__|\.)([a-z_]+)$/.exec(name)
  return m ? m[1] : null
}

export function computerApp(input: unknown): string {
  if (!input || typeof input !== 'object') return ''
  const at = input as Json
  for (const key of ['app', 'app_name', 'appName', 'bundle_id', 'name']) {
    const v = at[key]
    if (typeof v === 'string' && v.trim()) return v.trim()
  }
  return ''
}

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
