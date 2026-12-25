import { readFileSync } from 'node:fs'

export function serviceClient(serviceHome) {
  return async function request(type, body = {}, timeout = 60_000) {
    const pid = JSON.parse(readFileSync(`${serviceHome}/aries.pid`, 'utf8'))
    const token = readFileSync(`${serviceHome}/local-credential`, 'utf8').trim()
    const ws = new WebSocket(`ws://${pid.listen}/ws`)
    const requestId = crypto.randomUUID()
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`${type} timed out`)), timeout)
      ws.onopen = () => {
        ws.send(JSON.stringify({ type: 'hello', protocolVersion: 1, auth: { kind: 'localCredential', token } }))
        ws.send(JSON.stringify({ type: 'session', message: { ...body, type, requestId } }))
      }
      ws.onmessage = (e) => {
        if (typeof e.data !== 'string') return
        const frame = JSON.parse(e.data)
        if (frame.message?.payload?.requestId !== requestId) return
        clearTimeout(timer)
        ws.close()
        if (frame.message.type === 'rpc_error') reject(new Error(frame.message.payload.error))
        else resolve(frame.message.payload)
      }
      ws.onerror = () => reject(new Error('Could not reach the service'))
    })
  }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

export async function settle(request, agentId, { pending = false, timeout = 120_000 } = {}) {
  const end = Date.now() + timeout
  while (Date.now() < end) {
    const { agent } = await request('fetch_agent_request', { agentId })
    if (pending && agent?.pendingPermissions?.length) return agent
    if (!pending && agent && agent.status !== 'running' && agent.status !== 'initializing') return agent
    await sleep(500)
  }
  throw new Error(`agent ${agentId} did not settle`)
}

export async function startConversation(request, project, prompt, modeId) {
  const config = { provider: 'claude', cwd: project, ...(modeId ? { modeId } : {}) }
  const payload = await request(
    'workspace.create.request',
    {
      idempotencyKey: crypto.randomUUID(),
      source: { kind: 'directory', path: project },
      agent: { config, labels: {}, initialPrompt: prompt, clientMessageId: crypto.randomUUID() },
    },
    120_000,
  )
  return { workspaceId: payload.workspace?.id, agentId: payload.agent?.id }
}

export async function seed(request, project, { waiting = true } = {}) {
  await request('project.add.request', { cwd: project })
  const tour = await startConversation(request, project, 'Tour the timeline', 'bypassPermissions')
  await settle(request, tour.agentId)
  const out = { tour }
  if (!waiting) return out
  out.question = await startConversation(request, project, 'Ask me a question', 'default')
  await settle(request, out.question.agentId, { pending: true })
  out.plan = await startConversation(request, project, 'Plan the change', 'plan')
  await settle(request, out.plan.agentId, { pending: true })
  out.permission = await startConversation(request, project, 'Create a file', 'default')
  await settle(request, out.permission.agentId, { pending: true })
  return out
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const [serviceHome, project] = process.argv.slice(2)
  const request = serviceClient(serviceHome)
  console.log(JSON.stringify(await seed(request, project)))
}
