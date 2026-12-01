// "Fix with agent" and "Ask": a prompt about a pull request, put in the
// composer of the conversation it was opened from, or of a new
// conversation in the repository's project here, to read and send (as
// `src/store.rs`'s `fix_with_agent`).
//
// Seam: the conversation page takes the prompt as its `draft` param, the
// new-conversation page as `prompt` (and its folder as `path`).

import { router } from 'expo-router'

export function fixWithAgent(prompt: string, agentId?: string, root?: string): void {
  if (agentId) {
    router.push({ pathname: '/chat/[agentId]', params: { agentId, draft: prompt } })
    return
  }
  router.push({ pathname: '/new', params: root ? { prompt, path: root } : { prompt } })
}
