import { router } from 'expo-router'

export function fixWithAgent(prompt: string, agentId?: string, root?: string): void {
  if (agentId) {
    router.push({ pathname: '/chat/[agentId]', params: { agentId, draft: prompt } })
    return
  }
  router.push({ pathname: '/new', params: root ? { prompt, path: root } : { prompt } })
}
