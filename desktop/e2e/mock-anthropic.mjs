// A stand-in for the Anthropic Messages API, enough for Claude Code to run
// one turn: first a Bash tool call, then (given its result) a Markdown reply.
// A first message with "Create" asks for a command that needs permission;
// one with "Read the readme" reads README.md (in the working directory the
// system prompt names) instead of running a command.
// The latest message's words choose other turns: "Delegate a survey" starts
// a sub-agent (a Task call; its own conversation answers "SUBTASK"
// prompts), "Run the watcher" runs a command in the background, "List the
// files slowly" one that takes a few seconds, and "long story" is answered
// with a long reply.
import { createServer } from 'node:http'

const log = (...a) => {
  if (process.env.MOCK_LOG) console.log(new Date().toISOString().slice(11, 19), ...a)
}

const sse = (res, events) => {
  res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' })
  let i = 0
  const next = () => {
    if (i >= events.length) return res.end()
    const [event, data] = events[i++]
    res.write(`event: ${event}\ndata: ${JSON.stringify({ type: event, ...data })}\n\n`)
    setTimeout(next, event === 'content_block_delta' ? 60 : 15)
  }
  next()
}

const message = (id) => ({
  message: {
    id,
    type: 'message',
    role: 'assistant',
    model: 'claude-mock',
    content: [],
    stop_reason: null,
    stop_sequence: null,
    usage: { input_tokens: 1200, output_tokens: 1, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
  },
})

const textBlock = (index, text) => [
  ['content_block_start', { index, content_block: { type: 'text', text: '' } }],
  ...text.match(/[\s\S]{1,18}/g).map((chunk) => ['content_block_delta', { index, delta: { type: 'text_delta', text: chunk } }]),
  ['content_block_stop', { index }],
]

const STORY = Array.from(
  { length: 14 },
  (_, i) =>
    `### Part ${i + 1}\n\nThe lighthouse keeper counted the ships again (${i + 1}). Every night the beacon turned, and the README on the desk said nothing new. ${'The sea was calm. '.repeat(4)}`,
).join('\n\n')

const SUB_REPLY = 'Surveyed the folder: README.md is the only file, with a heading.'

const REPLY = `## What is here

The folder holds **one file** besides git's own:

- \`README.md\` — a heading and nothing else
- \`.git/\` — the repository

\`\`\`bash
$ cat README.md
# A
\`\`\`

| File | Size |
| --- | --- |
| README.md | 4 B |
`

/** A message's words (its text blocks; a tool's result is not words). */
const textOf = (m) =>
  !m ? '' : typeof m.content === 'string' ? m.content : (m.content ?? []).map((b) => (b.type === 'text' ? b.text : '')).join(' ')

/** Starts the mock on a free port; resolves to its server and port. */
export function startMock() {
  return new Promise((resolve) => {
    const server = createServer(handle)
    server.listen(0, '127.0.0.1', () => resolve({ server, port: server.address().port }))
  })
}

function handle(req, res) {
  let body = ''
  req.on('data', (c) => (body += c))
  req.on('end', () => {
    let json = {}
    try {
      json = JSON.parse(body || '{}')
    } catch {}
    const messages = json.messages ?? []
    const last = messages[messages.length - 1]
    const hasResult = Array.isArray(last?.content) && last.content.some((b) => b.type === 'tool_result')
    const tools = (json.tools ?? []).map((t) => t.name)
    if (hasResult && process.env.MOCK_LOG) log('result:', JSON.stringify(last.content).slice(0, 600))
    log(req.method, req.url, `stream=${!!json.stream}`, `tools=${tools.length}`, `result=${hasResult}`, JSON.stringify(textOf(messages.find((m) => m.role === 'user'))).slice(0, 80), JSON.stringify(textOf(last)).slice(0, 80))
    if (!req.url.startsWith('/v1/messages') || req.url.includes('count_tokens')) {
      res.writeHead(200, { 'content-type': 'application/json' })
      return res.end(JSON.stringify({ input_tokens: 100 }))
    }
    const id = `msg_${Math.random().toString(36).slice(2)}`
    if (!json.stream) {
      res.writeHead(200, { 'content-type': 'application/json' })
      return res.end(
        JSON.stringify({ ...message(id).message, content: [{ type: 'text', text: 'Listing files' }], stop_reason: 'end_turn' }),
      )
    }
    const end = (reason) => [
      ['message_delta', { delta: { stop_reason: reason, stop_sequence: null }, usage: { output_tokens: 42 } }],
      ['message_stop', {}],
    ]
    // A sub-agent's own conversation: it reports and is done.
    if (/SUBTASK/.test(textOf(messages.find((m) => m.role === 'user')))) {
      return sse(res, [['message_start', message(id)], ...textBlock(0, SUB_REPLY), ...end('end_turn')])
    }
    if (!tools.includes('Bash') || hasResult) {
      const text = tools.includes('Bash') ? REPLY : 'Listing files'
      return sse(res, [['message_start', message(id)], ...textBlock(0, text), ...end('end_turn')])
    }
    // The first user message's text: "Create …" asks for a command that needs permission.
    const first = messages.find((m) => m.role === 'user')
    const said = textOf(first)
    // The latest message written (not a tool's result): what this turn is about.
    const latest = textOf([...messages].reverse().find((m) => m.role === 'user' && textOf(m).trim())) || said
    let tool = 'Bash'
    let input = /Create/.test(said)
      ? JSON.stringify({ command: 'touch notes.txt && ls -la', description: 'Create notes.txt' })
      : JSON.stringify({ command: 'ls -la', description: 'List the files here' })
    if (/Delegate a survey/.test(latest) && (tools.includes('Task') || tools.includes('Agent'))) {
      tool = tools.includes('Agent') ? 'Agent' : 'Task'
      input = JSON.stringify({
        description: 'Survey the folder',
        prompt: 'SUBTASK: list the files in this folder and say what they are.',
        subagent_type: 'general-purpose',
      })
    } else if (/Run the watcher/.test(latest)) {
      input = JSON.stringify({ command: 'sleep 120', description: 'Watch the build', run_in_background: true })
    } else if (/List the files slowly/i.test(latest)) {
      input = JSON.stringify({ command: 'sleep 6 && ls -la', description: 'List the files slowly' })
    } else if (/long story/.test(latest)) {
      return sse(res, [['message_start', message(id)], ...textBlock(0, STORY), ...end('end_turn')])
    } else {
      const cwd = /working directory: ([^\n"\\]+)/i.exec(body)?.[1]?.trim()
      if (/Read the readme/i.test(said) && cwd && tools.includes('Read')) {
        tool = 'Read'
        input = JSON.stringify({ file_path: `${cwd}/README.md` })
      }
    }
    sse(res, [
      ['message_start', message(id)],
      ...textBlock(0, 'Let me look at the folder.'),
      ['content_block_start', { index: 1, content_block: { type: 'tool_use', id: `toolu_${id}`, name: tool, input: {} } }],
      ['content_block_delta', { index: 1, delta: { type: 'input_json_delta', partial_json: input } }],
      ['content_block_stop', { index: 1 }],
      ...end('tool_use'),
    ])
  })
}
