import './conversation.css'
import { registerCommands } from '@/lib/registry'
import { openAgentId, useApp } from '@/store/app'
import { type SendBehavior, updateSettings, useSettings } from '@/store/settings'
import { FIND_EVENT } from '@aries/core/conversation'
import { fork, watchElsewhere } from './store'

const openAgent = () => {
  const id = openAgentId()
  return id ? useApp.getState().agents[id] : undefined
}

const behaviors: [SendBehavior, string][] = [
  ['steer', 'Steer: a message joins the turn under way'],
  ['interrupt', 'Interrupt: a message stops the turn under way'],
  ['queue', 'Queue: a message waits for the turn to end'],
]

registerCommands([
  {
    id: 'conversation.find',
    label: 'Find in conversation',
    group: 'Conversation',
    shortcut: '⌘F',
    keywords: ['search', 'chat'],
    run: () => window.dispatchEvent(new Event(FIND_EVENT)),
    when: () => !!openAgent(),
  },
  {
    id: 'conversation.fork',
    label: 'Fork conversation',
    group: 'Conversation',
    keywords: ['branch', 'copy', 'new'],
    run: () => {
      const agent = openAgent()
      if (agent) void fork(agent)
    },
    when: () => !!openAgent(),
  },
  ...behaviors.map(([behavior, label]) => ({
    id: `conversation.send.${behavior}`,
    label: `While working, ${label.charAt(0).toLowerCase()}${label.slice(1)}`,
    group: 'Conversation',
    keywords: ['send', 'behavior', behavior],
    run: () => updateSettings({ sendBehavior: behavior }),
    when: () => useSettings.getState().sendBehavior !== behavior,
  })),
])

watchElsewhere()
