import './composer.css'
import { registerCommands } from '@/lib/registry'
import { installWindowDrop, useComposerUi } from './attach'
import { focusShown } from './actions'
import { dictate } from './dictation'

installWindowDrop()

registerCommands([
  {
    id: 'composer.focus',
    label: 'Focus the message box',
    group: 'Conversation',
    shortcut: '⌘L',
    keywords: ['composer', 'input', 'type'],
    run: focusShown,
    when: () => !!useComposerUi.getState().shown,
  },
  {
    id: 'composer.dictate',
    label: 'Dictate',
    group: 'Conversation',
    keywords: ['voice', 'speech', 'microphone', 'dictation'],
    run: () => dictate(),
    when: () => !!useComposerUi.getState().shown,
  },
])

window.addEventListener('keydown', (e) => {
  if (
    e.metaKey &&
    !e.shiftKey &&
    !e.altKey &&
    !e.ctrlKey &&
    e.key.toLowerCase() === 'l' &&
    useComposerUi.getState().shown
  ) {
    e.preventDefault()
    focusShown()
  }
})

export { ChipPreview } from './bars'
export { McpDialog } from './Mcp'
