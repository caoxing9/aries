import './composer.css'
import { registerCommands } from '@/lib/registry'
import { onConnected, onServiceEvent } from '@/store/app'
import { useHosts } from '../hosts/store'
import { installWindowDrop, useComposerUi } from './attach'
import { focusShown } from './actions'
import { loadLocalModels } from './controls'
import { dictate } from './dictation'

installWindowDrop()
onConnected(loadLocalModels)
onServiceEvent('providers_snapshot_update', loadLocalModels)
useHosts.subscribe((next, previous) => {
  if (next.state?.via !== previous.state?.via) loadLocalModels()
})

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
