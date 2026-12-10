// Settings › MCP: the servers Claude and Codex keep in their own files, in a
// throwaway HOME, listed with who has them; one only Claude has shared with
// the rest (but not to Codex or Grok, which have no SSE); one added for some agents,
// its secret a ${NAME}; one changed; one removed; the one magpie wrote shown
// as magpie's and left alone.
//   pnpm run build && node e2e/mcp.mjs
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { launch } from './harness.mjs'

const check = (ok, what) => {
  if (!ok) throw new Error(`mcp: ${what}`)
  console.log(`  ok  ${what}`)
}

const { page, home, serviceHome, errors, close, shot } = await launch({
  files: {
    '.claude.json': JSON.stringify(
      {
        numStartups: 7,
        mcpServers: {
          'magpie-artifacts': { type: 'stdio', command: 'magpie', args: ['mcp'] },
          linear: { type: 'http', url: 'https://mcp.linear.app/mcp', headers: { Authorization: 'Bearer lin_123' } },
          events: { type: 'sse', url: 'https://events.example/sse' },
        },
      },
      null,
      2,
    ),
    '.codex/config.toml': '# mine\nmodel = "gpt-5"\n\n[mcp_servers.linear]\nurl = "https://mcp.linear.app/mcp"\n',
    '.grok/config.toml': '',
    '.gemini/settings.json': '{"theme":"Default"}',
    '.config/magpie/library.json': JSON.stringify({ applied: { claude: { mcp: ['magpie-artifacts'] } } }),
  },
})
const claude = () => JSON.parse(readFileSync(join(home, '.claude.json'), 'utf8'))
const codex = () => readFileSync(join(home, '.codex/config.toml'), 'utf8')
const grok = () => readFileSync(join(home, '.grok/config.toml'), 'utf8')
const gemini = () => JSON.parse(readFileSync(join(home, '.gemini/settings.json'), 'utf8'))
try {
  await page.keyboard.press('Meta+Comma')
  await page.getByRole('navigation', { name: 'Settings' }).getByRole('button', { name: 'MCP' }).click()
  const row = (name) => page.locator(`[data-mcp="${name}"]`)
  await row('linear').waitFor()
  check(await row('magpie-artifacts').getByText('Magpie', { exact: true }).isVisible(), 'magpie’s said to be')
  check(await row('linear').getByText('Differs').isVisible(), 'one Codex has otherwise said to differ')
  await shot('mcp')

  // Shared: Gemini gets it, Codex and Grok (no SSE) do not.
  await row('events').hover()
  await row('events').getByRole('button', { name: 'Share it' }).click()
  await page.getByText('Every agent has events now').waitFor()
  check(gemini().mcpServers?.events?.url === 'https://events.example/sse', 'shared into Gemini’s file, as SSE')
  check(gemini().theme === 'Default', 'the rest of it as it was')
  check(!codex().includes('events') && !grok().includes('events'), 'not into Codex’s or Grok’s, which have no SSE')
  check(existsSync(join(serviceHome, 'mcp-backup')), 'its file copied aside first')

  // Added, its secret a reference.
  await page.getByRole('button', { name: 'Add', exact: true }).click()
  const form = page.getByRole('dialog')
  await form.getByPlaceholder('github', { exact: true }).fill('github')
  await form
    .getByPlaceholder('npx -y @modelcontextprotocol/server-github')
    .fill('npx -y @modelcontextprotocol/server-github')
  await form.getByPlaceholder('GITHUB_TOKEN').first().fill('GITHUB_TOKEN')
  await form.getByPlaceholder('Value, or ${NAME}').first().fill('${GITHUB_TOKEN}')
  await shot('mcp-add')
  await form.getByRole('button', { name: 'Add', exact: true }).click()
  await row('github').waitFor()
  check(claude().mcpServers.github?.env?.GITHUB_TOKEN === '${GITHUB_TOKEN}', 'written for Claude as it is')
  check(codex().includes('env_vars = ["GITHUB_TOKEN"]'), 'for Codex, passed on by name')
  check(codex().startsWith('# mine\nmodel = "gpt-5"\n'), 'the rest of Codex’s file as it was')
  check(claude().numStartups === 7, 'the rest of Claude’s too')

  // Changed: the masked secret kept, Grok no more.
  await row('linear').click()
  await form.getByRole('checkbox').nth(0).waitFor()
  check((await form.locator('input[value="••••••"]').count()) === 1, 'its secret masked')
  await form.getByPlaceholder('https://mcp.example.com/mcp').fill('https://mcp.linear.app/v2/mcp')
  await form.getByRole('button', { name: 'Save' }).click()
  await page.getByText('Saved linear').waitFor()
  check(claude().mcpServers.linear.url === 'https://mcp.linear.app/v2/mcp', 'changed')
  check(claude().mcpServers.linear.headers.Authorization === 'Bearer lin_123', 'its secret kept as it was')
  check(codex().includes('https://mcp.linear.app/v2/mcp'), 'in Codex too')

  // Magpie's: only looked at.
  await row('magpie-artifacts').click()
  await form.getByText('Kept by Magpie: change it there').first().waitFor()
  check((await form.getByRole('button', { name: 'Save' }).count()) === 0, 'magpie’s cannot be changed here')
  await page.keyboard.press('Escape')

  // Removed from every agent.
  await row('events').hover()
  await row('events')
    .getByRole('button', { name: /Actions for/ })
    .click()
  await page.getByRole('menuitem', { name: 'Remove…' }).click()
  await page.getByRole('alertdialog').getByRole('button', { name: 'Remove' }).click()
  await row('events').waitFor({ state: 'detached' })
  check(!claude().mcpServers.events && !gemini().mcpServers.events, 'removed from each')
  check(claude().mcpServers['magpie-artifacts'], 'magpie’s still there')
  check(readdirSync(join(serviceHome, 'mcp-backup')).length > 0, 'copies kept')
  await shot('mcp-done')
  check(errors.length === 0, `no page errors${errors.length ? `: ${errors.join(' | ')}` : ''}`)
} finally {
  await close()
}
