// A stand-in GitHub CLI for the pull request screens: `gh` answers what
// `src/main/github.ts` (the NSH app's `src/github.rs`) asks of it, from a
// few made-up pull requests in two repositories, one with failing checks.
// An action (merge, close, …) and a comment are kept in a file beside it,
// so the pull request shows them after. Nothing reaches GitHub.
//
//   const dir = writeGhStandin(mkdtempSync(...))   // then put `dir` first on PATH

import { chmodSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

const SCRIPT = String.raw`
const fs = require('node:fs')
const path = require('node:path')
const stateFile = path.join(__dirname, 'gh-state.json')
const state = fs.existsSync(stateFile) ? JSON.parse(fs.readFileSync(stateFile, 'utf8')) : {}
const save = () => fs.writeFileSync(stateFile, JSON.stringify(state))
const args = process.argv.slice(2)
const flag = (name) => args.includes(name)
const value = (name) => (args.includes(name) ? args[args.indexOf(name) + 1] : undefined)
const ago = (minutes) => new Date(Date.now() - minutes * 60_000).toISOString().replace(/\.\d+Z$/, 'Z')
const out = (v) => process.stdout.write(typeof v === 'string' ? v : JSON.stringify(v))

const PRS = [
  { repo: 'example/proj-a', number: 7, title: 'Tidy the app and add notes', author: 'octocat', state: 'OPEN', draft: false, updated: 25, created: 60 * 26, labels: ['enhancement'], review: true,
    head: 'feature/tidy', base: 'main', additions: 14, deletions: 5, files: 2, mergeable: 'MERGEABLE', decision: 'REVIEW_REQUIRED', assignees: ['octocat'],
    body: 'Reads the port from \`PORT\` and logs where the server listens.\n\n- Requests time out after 10 s\n- Notes on the change in \`notes.md\`',
    checks: [
      { __typename: 'CheckRun', name: 'build', workflowName: 'CI', status: 'COMPLETED', conclusion: 'SUCCESS', detailsUrl: 'https://github.com/example/proj-a/actions/runs/1' },
      { __typename: 'CheckRun', name: 'test', workflowName: 'CI', status: 'COMPLETED', conclusion: 'FAILURE', detailsUrl: 'https://github.com/example/proj-a/actions/runs/2' },
      { __typename: 'CheckRun', name: 'lint', workflowName: 'CI', status: 'IN_PROGRESS', conclusion: '', detailsUrl: 'https://github.com/example/proj-a/actions/runs/3' },
      { __typename: 'StatusContext', context: 'vercel', state: 'SUCCESS', targetUrl: 'https://vercel.com/example/proj-a' },
    ],
    comments: [{ author: { login: 'hubot' }, body: 'Should the port be checked to be a number?', createdAt: ago(50) }],
    reviews: [{ author: { login: 'monalisa' }, body: 'Looks good to me.', state: 'APPROVED', submittedAt: ago(30) }] },
  { repo: 'example/proj-a', number: 9, title: 'Rework the server start-up', author: 'octocat', state: 'OPEN', draft: true, updated: 60 * 5, created: 60 * 30, labels: [], review: false,
    head: 'feature/server', base: 'main', additions: 120, deletions: 48, files: 6, mergeable: 'CONFLICTING', decision: '', assignees: [], body: '', checks: [], comments: [], reviews: [] },
  { repo: 'acme/widgets', number: 42, title: 'Fix the flaky upload test', author: 'hubot', state: 'OPEN', draft: false, updated: 60 * 3, created: 60 * 24 * 3, labels: ['bug', 'ci'], review: false,
    head: 'fix/upload-test', base: 'main', additions: 8, deletions: 3, files: 1, mergeable: 'MERGEABLE', decision: 'APPROVED', assignees: ['hubot', 'monalisa'],
    body: 'The upload test waited on a fixed timer; it now waits for the request.',
    checks: [{ __typename: 'CheckRun', name: 'unit', workflowName: 'Tests', status: 'COMPLETED', conclusion: 'SUCCESS', detailsUrl: 'https://github.com/acme/widgets/actions/runs/7' }],
    comments: [], reviews: [] },
  { repo: 'example/proj-a', number: 3, title: 'Add the app', author: 'octocat', state: 'MERGED', draft: false, updated: 60 * 24 * 2, created: 60 * 24 * 4, labels: [], review: false,
    head: 'feature/app', base: 'main', additions: 30, deletions: 0, files: 2, mergeable: 'UNKNOWN', decision: 'APPROVED', assignees: [], body: 'The first version.', checks: [], comments: [], reviews: [] },
  { repo: 'acme/widgets', number: 40, title: 'Try a new bundler', author: 'monalisa', state: 'CLOSED', draft: false, updated: 60 * 24 * 6, created: 60 * 24 * 9, labels: ['experiment'], review: false,
    head: 'try/bundler', base: 'main', additions: 210, deletions: 160, files: 12, mergeable: 'UNKNOWN', decision: '', assignees: [], body: 'Not worth it for now.', checks: [], comments: [], reviews: [] },
]

const keyOf = (p) => p.repo + '#' + p.number
const current = (p) => ({ ...p, ...(state[keyOf(p)] ?? {}) })
const find = () => {
  const repo = value('--repo')
  const number = Number(args[2])
  const p = PRS.find((x) => x.repo === repo && x.number === number)
  if (!p) {
    process.stderr.write('GraphQL: Could not resolve to a PullRequest with the number of ' + number + '.\n')
    process.exit(1)
  }
  return current(p)
}
const searchRow = (p) => ({ number: p.number, title: p.title, repository: { name: p.repo.split('/')[1], nameWithOwner: p.repo }, updatedAt: ago(p.updated), createdAt: ago(p.created),
  isDraft: p.draft, author: { login: p.author }, url: 'https://github.com/' + p.repo + '/pull/' + p.number, labels: p.labels.map((name) => ({ name })) })

const cmd = args[0] + ' ' + args[1]
if (cmd === 'search prs') {
  const all = PRS.map(current)
  if (value('--review-requested')) out(all.filter((p) => p.review && p.state === 'OPEN').map((p) => ({ number: p.number, repository: { nameWithOwner: p.repo } })))
  else if (flag('--merged')) out(all.filter((p) => p.state === 'MERGED').map(searchRow))
  else if (value('--state') === 'closed') out(all.filter((p) => p.state === 'CLOSED').map(searchRow))
  else out(all.filter((p) => p.state === 'OPEN').map(searchRow))
} else if (cmd === 'pr view') {
  const p = find()
  const fields = value('--json') ?? ''
  if (fields === 'statusCheckRollup') out({ statusCheckRollup: p.checks })
  else
    out({ number: p.number, title: p.title, state: p.state, isDraft: p.draft, author: { login: p.author }, body: p.body, url: 'https://github.com/' + p.repo + '/pull/' + p.number,
      headRefName: p.head, baseRefName: p.base, updatedAt: ago(p.updated), createdAt: ago(p.created), additions: p.additions, deletions: p.deletions, changedFiles: p.files,
      mergeable: p.mergeable, reviewDecision: p.decision, labels: p.labels.map((name) => ({ name })), assignees: p.assignees.map((login) => ({ login })),
      comments: [...p.comments, ...(state[keyOf(p) + ':comments'] ?? [])], reviews: p.reviews })
} else if (cmd === 'pr diff') {
  find()
  out([
    'diff --git a/src/app.ts b/src/app.ts',
    'index 1111111..2222222 100644',
    '--- a/src/app.ts',
    '+++ b/src/app.ts',
    '@@ -1,12 +1,12 @@',
    " // The app's entry.",
    " import { serve } from './server'",
    ' ',
    '-const port = 3000',
    "-const host = 'localhost'",
    '+const port = Number(process.env.PORT ?? 3000)',
    "+const host = '127.0.0.1'",
    ' ',
    ' export function start() {',
    '   const server = serve({ port, host })',
    "-  console.log('listening on', port)",
    '+  console.info(\`listening on http://\${host}:\${port}\`)',
    '   return server',
    ' }',
    ' ',
    'diff --git a/notes.md b/notes.md',
    'new file mode 100644',
    'index 0000000..3333333',
    '--- /dev/null',
    '+++ b/notes.md',
    '@@ -0,0 +1,4 @@',
    '+# Notes',
    '+',
    '+- The port comes from \`PORT\` now.',
    '+- Requests time out sooner.',
    '',
  ].join('\n'))
} else if (args[0] === 'pr' && ['merge', 'ready', 'close', 'reopen'].includes(args[1])) {
  const p = find()
  const k = keyOf(p)
  if (args[1] === 'merge') state[k] = { ...state[k], state: 'MERGED' }
  else if (args[1] === 'ready') state[k] = { ...state[k], draft: flag('--undo') }
  else if (args[1] === 'close') state[k] = { ...state[k], state: 'CLOSED' }
  else state[k] = { ...state[k], state: 'OPEN' }
  save()
} else if (cmd === 'pr comment') {
  const p = find()
  const k = keyOf(p) + ':comments'
  state[k] = [...(state[k] ?? []), { author: { login: 'you' }, body: value('--body') ?? '', createdAt: new Date().toISOString() }]
  save()
} else {
  process.stderr.write('gh stand-in: ' + args.join(' ') + '\n')
  process.exit(1)
}
`

/** Writes `gh` (run by this Node) into `dir`; returns `dir`. */
export function writeGhStandin(dir, node = process.execPath) {
  writeFileSync(join(dir, 'gh'), `#!${node}\n${SCRIPT}`)
  chmodSync(join(dir, 'gh'), 0o755)
  return dir
}

// Run as a script: `node gh-standin.mjs <dir>`.
if (process.argv[1]?.endsWith('gh-standin.mjs') && process.argv[2]) writeGhStandin(process.argv[2])
