const query = new URLSearchParams(typeof location === 'undefined' ? '' : location.search)

export const ownConversation: string | null = query.get('conversation')

export const isMainWindow = ownConversation === null

export const windowId: string = query.get('window') ?? 'main'

export function openInNewWindow(agentId: string): void {
  window.aries.openConversationWindow(agentId)
}
