// Which of the app's windows this page is in. The main one is always there
// (closed on macOS, it is only put away) and does what is done once for the
// whole app: the notifications and the Dock's badge, keeping the Mac awake,
// sending what is queued, updating the service, keeping the layout. The
// others are conversations opened in a window of their own, gone when closed.

// What the main process opened it with (`loadPage` in `src/main/window.ts`).
const query = new URLSearchParams(typeof location === 'undefined' ? '' : location.search)

/** The conversation this window was opened for; `null` in the main window. */
export const ownConversation: string | null = query.get('conversation')

export const isMainWindow = ownConversation === null

/** This window, among the app's. */
export const windowId: string = query.get('window') ?? 'main'

/** Opens a conversation in a window of its own; this one stays as it is. */
export function openInNewWindow(agentId: string): void {
  window.aries.openConversationWindow(agentId)
}
