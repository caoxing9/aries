// A stand-in for the Anthropic Messages API, enough for Claude Code to run
// one turn: first a Bash tool call, then (given its result) a Markdown reply.
// A first message with "Create" asks for a command that needs permission;
// one with "Read the readme" reads README.md (in the working directory the
// system prompt names) instead of running a command.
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
    log(req.method, req.url, `stream=${!!json.stream}`, `tools=${tools.length}`, `result=${hasResult}`)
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
    if (!tools.includes('Bash') || hasResult) {
      const text = tools.includes('Bash') ? REPLY : 'Listing files'
      return sse(res, [['message_start', message(id)], ...textBlock(0, text), ...end('end_turn')])
    }
    // The first user message's text: "Create …" asks for a command that needs permission.
    const first = messages.find((m) => m.role === 'user')
    const said = typeof first?.content === 'string' ? first.content : (first?.content ?? []).map((b) => b.text ?? '').join(' ')
    const cwd = /working directory: ([^\n"\\]+)/i.exec(body)?.[1]?.trim()
    const reads = /Read the readme/i.test(said) && cwd && tools.includes('Read')
    const input = reads
      ? JSON.stringify({ file_path: `${cwd}/README.md` })
      : /Create/.test(said)
        ? JSON.stringify({ command: 'touch notes.txt && ls -la', description: 'Create notes.txt' })
        : JSON.stringify({ command: 'ls -la', description: 'List the files here' })
    sse(res, [
      ['message_start', message(id)],
      ...textBlock(0, 'Let me look at the folder.'),
      ['content_block_start', { index: 1, content_block: { type: 'tool_use', id: `toolu_${id}`, name: reads ? 'Read' : 'Bash', input: {} } }],
      ['content_block_delta', { index: 1, delta: { type: 'input_json_delta', partial_json: input } }],
      ['content_block_stop', { index: 1 }],
      ...end('tool_use'),
    ])
  })
}
