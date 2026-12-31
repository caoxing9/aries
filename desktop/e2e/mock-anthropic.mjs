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
  ...text
    .match(/[\s\S]{1,18}/g)
    .map((chunk) => ['content_block_delta', { index, delta: { type: 'text_delta', text: chunk } }]),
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

const textOf = (m) =>
  !m
    ? ''
    : typeof m.content === 'string'
      ? m.content
      : (m.content ?? []).map((b) => (b.type === 'text' ? b.text : '')).join(' ')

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
    log(
      req.method,
      req.url,
      `stream=${!!json.stream}`,
      `tools=${tools.join(',')}`,
      `result=${hasResult}`,
      JSON.stringify(textOf(messages.find((m) => m.role === 'user'))).slice(0, 80),
      JSON.stringify(textOf(last)).slice(0, 80),
    )
    if (!req.url.startsWith('/v1/messages') || req.url.includes('count_tokens')) {
      res.writeHead(200, { 'content-type': 'application/json' })
      return res.end(JSON.stringify({ input_tokens: 100 }))
    }
    const id = `msg_${Math.random().toString(36).slice(2)}`
    if (!json.stream) {
      res.writeHead(200, { 'content-type': 'application/json' })
      return res.end(
        JSON.stringify({
          ...message(id).message,
          content: [{ type: 'text', text: 'Listing files' }],
          stop_reason: 'end_turn',
        }),
      )
    }
    const end = (reason) => [
      ['message_delta', { delta: { stop_reason: reason, stop_sequence: null }, usage: { output_tokens: 42 } }],
      ['message_stop', {}],
    ]
    if (/SUBTASK/.test(textOf(messages.find((m) => m.role === 'user')))) {
      return sse(res, [['message_start', message(id)], ...textBlock(0, SUB_REPLY), ...end('end_turn')])
    }
    const tourOf = textOf([...messages].reverse().find(written))
    if (
      tools.includes('Bash') &&
      (/Tour the timeline/.test(tourOf) || /Ask me a question/.test(tourOf) || /Plan the change/.test(tourOf))
    ) {
      const cwd = /working directory: ([^\n"\\]+)/i.exec(body)?.[1]?.trim() ?? '/tmp'
      const planFile = /(\/[^\s"'\\`]*\/plans\/[\w.-]+?\.md)/.exec(body)?.[1]
      const events = tour(tourOf, tourStep(messages), cwd, tools, planFile)
      return sse(res, [['message_start', message(id)], ...events.blocks(id), ...end(events.stop)])
    }
    const folderTool = (name) => tools.find((t) => t.includes('aries_folder') && t.endsWith(name))
    if (/Work on my folder/.test(tourOf)) {
      const steps = [
        ['folder_read', { path: 'README.md' }],
        ['folder_edit', { path: 'README.md', old: '# A', new: '# A, from afar' }],
        ['folder_read', { path: '../outside.txt' }],
        ['folder_run', { command: 'cat README.md > copied.txt; cat ../outside.txt' }],
        ['folder_run', { command: 'touch allowed.txt', secrets: true }],
        ['folder_run', { command: 'touch refused.txt', network: true }],
      ]
      const step = steps[tourStep(messages)]
      const last = messages.at(-1)
      const results = messages.flatMap((m) =>
        Array.isArray(m.content)
          ? m.content.filter((b) => b.type === 'tool_result').map((b) => JSON.stringify(b.content))
          : [],
      )
      const own =
        /^(WebSearch|Todo\w+|Task(Create|Update|List|Get)|AskUserQuestion|EnterPlanMode|ExitPlanMode|DeferredToolPlaceholder)$/
      const local = tools.filter((t) => !own.test(t) && !t.includes('aries_folder'))
      const told = JSON.stringify([json.system, messages]).includes('ONLY-THERE')
      const name = step && folderTool(step[0])
      if (step && name && last)
        return sse(res, [['message_start', message(id)], ...toolBlock(0, id, name, step[1]), ...end('tool_use')])
      const said = `Local tools: ${local.join(',') || 'none'}. Told of that computer: ${told ? 'yes' : 'nothing'}.\n\n${name || !step ? 'All done there.' : `No ${step[0]} tool.`}\n\n\`\`\`\n${results.join('\n')}\n\`\`\``
      return sse(res, [['message_start', message(id)], ...textBlock(0, said), ...end('end_turn')])
    }
    if (hasResult && tourOf.includes('Check the reading position')) {
      const sections = Array.from({ length: 40 }, (_, i) => 'Section ' + (i + 1)).join('\n\n')
      return sse(res, [['message_start', message(id)], ...textBlock(0, sections), ...end('end_turn')])
    }
    if (!tools.includes('Bash') || hasResult) {
      const text = tools.includes('Bash') ? REPLY : 'Listing files'
      return sse(res, [['message_start', message(id)], ...textBlock(0, text), ...end('end_turn')])
    }
    const first = messages.find((m) => m.role === 'user')
    const said = textOf(first)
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
    } else if (/Keep at it/i.test(latest)) {
      input = JSON.stringify({ command: 'sleep 30 && ls -la', description: 'Keep at it' })
    } else if (/long story/.test(latest)) {
      return sse(res, [['message_start', message(id)], ...textBlock(0, STORY), ...end('end_turn')])
    } else if (/Take your time/.test(latest)) {
      setTimeout(() => {
        if (!res.writableEnded && !res.destroyed)
          sse(res, [['message_start', message(id)], ...textBlock(0, 'Done.'), ...end('end_turn')])
      }, 30_000)
      return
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
      [
        'content_block_start',
        { index: 1, content_block: { type: 'tool_use', id: `toolu_${id}`, name: tool, input: {} } },
      ],
      ['content_block_delta', { index: 1, delta: { type: 'input_json_delta', partial_json: input } }],
      ['content_block_stop', { index: 1 }],
      ...end('tool_use'),
    ])
  })
}

const written = (m) =>
  m.role === 'user' &&
  !(Array.isArray(m.content) && m.content.some((b) => b.type === 'tool_result')) &&
  !!textOf(m).trim()

function tourStep(messages) {
  let at = -1
  messages.forEach((m, i) => {
    if (written(m)) at = i
  })
  return messages.slice(at + 1).filter((m) => m.role === 'assistant').length
}

const thinkingBlock = (index, text) => [
  ['content_block_start', { index, content_block: { type: 'thinking', thinking: '' } }],
  ...text
    .match(/[\s\S]{1,24}/g)
    .map((chunk) => ['content_block_delta', { index, delta: { type: 'thinking_delta', thinking: chunk } }]),
  ['content_block_delta', { index, delta: { type: 'signature_delta', signature: 'c2lnbmF0dXJl' } }],
  ['content_block_stop', { index }],
]

const toolBlock = (index, id, name, input) => [
  ['content_block_start', { index, content_block: { type: 'tool_use', id: `toolu_${id}_${index}`, name, input: {} } }],
  ['content_block_delta', { index, delta: { type: 'input_json_delta', partial_json: JSON.stringify(input) } }],
  ['content_block_stop', { index }],
]

const REPORT =
  '<!doctype html><html><body style="font-family:-apple-system;padding:24px;background:#f5f2ea"><h1>Report</h1><p>The folder holds one file.</p></body></html>'

function tour(latest, step, cwd, tools, planFile) {
  const one = (stop, blocks) => ({ stop, blocks })
  if (/Ask me a question/.test(latest)) {
    if (step > 0 || !tools.includes('AskUserQuestion')) return one('end_turn', () => textBlock(0, 'Thanks, noted.'))
    return one('tool_use', (id) =>
      toolBlock(0, id, 'AskUserQuestion', {
        questions: [
          {
            question: 'Which file should the report go in?',
            header: 'Report',
            multiSelect: false,
            options: [
              { label: 'report.html', description: 'A web page beside the readme' },
              { label: 'REPORT.md', description: 'Markdown, read on GitHub' },
            ],
          },
        ],
      }),
    )
  }
  if (/Plan the change/.test(latest)) {
    const plan = '## Plan\n\n1. Read `README.md`\n2. Add a line under its heading\n3. Write `report.html`'
    if (planFile && step === 0)
      return one('tool_use', (id) => toolBlock(0, id, 'Write', { file_path: planFile, content: plan }))
    if (step === (planFile ? 1 : 0))
      return one('tool_use', (id) => toolBlock(0, id, 'ExitPlanMode', planFile ? {} : { plan }))
    return one('end_turn', () => textBlock(0, 'Plan noted.'))
  }
  const steps = [
    (id) => [
      ...thinkingBlock(0, 'The user wants a tour. Read the readme before changing it, then write a report.'),
      ...textBlock(1, 'I will read the readme first.'),
      ...toolBlock(2, id, 'Read', { file_path: `${cwd}/README.md` }),
    ],
    (id) => toolBlock(0, id, 'Bash', { command: `cd ${cwd} && grep -n A README.md`, description: 'Find the heading' }),
    (id) => toolBlock(0, id, 'Bash', { command: 'ls -la', description: 'List the files' }),
    (id) => toolBlock(0, id, 'Bash', { command: 'cat missing.txt', description: 'Read a file that is not there' }),
    (id) => [
      ...thinkingBlock(0, 'The readme is one heading. Add a line under it.'),
      ...toolBlock(1, id, 'Edit', {
        file_path: `${cwd}/README.md`,
        old_string: '# A',
        new_string: '# A\n\nA line added by the tour.',
      }),
    ],
    (id) => toolBlock(0, id, 'Write', { file_path: `${cwd}/report.html`, content: REPORT }),
  ]
  if (step < steps.length) return one('tool_use', steps[step])
  return one('end_turn', () =>
    textBlock(
      0,
      `Done. The readme has a new line, and the report is in \`${cwd}/report.html\`.\n\n> The folder holds one file.\n> It reads well.\n\nSee [the docs](https://example.com/docs) for more, or run:\n\n\`\`\`bash\nopen report.html\n\`\`\``,
    ),
  )
}
