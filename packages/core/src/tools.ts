// A tool call as the conversation names it: its verb ("Run", "Read file"…)
// and whether it has anything to show beyond its row.

import { t } from './i18n'
import type { Item } from './timeline'

type Tool = Extract<Item, { kind: 'tool' }>

/** What a call does, as a verb for its row: a tool of no kind known by its own name. */
export function toolVerb(kind: string, name: string): string {
  switch (kind) {
    case 'shell':
      return t('Run')
    case 'read':
      return t('Read file')
    case 'edit':
      return t('Edit file')
    case 'write':
      return t('Write file')
    case 'search':
      return t('Search')
    case 'fetch':
      return t('Open page')
    case 'sub_agent':
      return t('Subagent')
    case 'plan':
      return t('Update plan')
    default:
      if (name.toLowerCase().includes('todo')) return t('Update plan')
      return name.split('__').pop() || name
  }
}

/** Whether a call has anything to show beyond its row. */
export function hasBody(tool: Tool): boolean {
  return tool.error !== undefined || Object.entries(tool.detail).some(([k, v]) => k !== 'type' && v !== null && v !== undefined)
}
