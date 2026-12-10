// Terminals, files and the editor, in the real app against its own service:
// a shell in the Terminal panel (tabs, input, Unicode, resize, replay),
// the Files panel's tree and context menu, the editor's save and its
// conflict, an image, a download, and a file opened from the conversation.
//   pnpm run build && node e2e/terminal.mjs
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, statSync, utimesSync, writeFileSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { deflateSync } from 'node:zlib'
import { launch } from './harness.mjs'

/** A small PNG: a clay square with an ivory dot. */
function png(size = 24) {
  const crcTable = Array.from({ length: 256 }, (_, n) => {
    let c = n
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
    return c >>> 0
  })
  const crc = (buf) => {
    let c = 0xffffffff
    for (const b of buf) c = crcTable[(c ^ b) & 0xff] ^ (c >>> 8)
    return (c ^ 0xffffffff) >>> 0
  }
  const chunk = (type, data) => {
    const out = Buffer.alloc(12 + data.length)
    out.writeUInt32BE(data.length, 0)
    out.write(type, 4, 'ascii')
    data.copy(out, 8)
    out.writeUInt32BE(crc(out.subarray(4, 8 + data.length)), 8 + data.length)
    return out
  }
  const ihdr = Buffer.alloc(13)
  ihdr.writeUInt32BE(size, 0)
  ihdr.writeUInt32BE(size, 4)
  ihdr[8] = 8
  ihdr[9] = 2
  const rows = []
  for (let y = 0; y < size; y++) {
    rows.push(0)
    for (let x = 0; x < size; x++) {
      const d = Math.hypot(x - size / 2, y - size / 2) < size / 5
      rows.push(...(d ? [250, 249, 245] : [201, 100, 66]))
    }
  }
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', deflateSync(Buffer.from(rows))),
    chunk('IEND', Buffer.alloc(0)),
  ])
}

const step = (name) => console.log(`terminal e2e: ${name}`)

// zsh, whatever the machine's login shell is (bash on CI's Macs): the
// prompt the test waits for is the one its .zshrc sets.
const t = await launch({ env: { SHELL: '/bin/zsh' } })
const { page, app } = t
const proj = t.project
try {
  // The shell starts without zsh's first-run questions.
  writeFileSync(join(t.home, '.zshrc'), 'PS1="%1~ %# "\n')
  mkdirSync(join(proj, 'src'), { recursive: true })
  writeFileSync(
    join(proj, 'src', 'hello.ts'),
    'export function hello(name: string): string {\n  // A greeting\n  return `Hello, ${name}!`\n}\n',
  )
  writeFileSync(join(proj, 'notes-中文.md'), '# 笔记\n\nUTF-8 text: café, 日本語\n')
  const logo = png()
  writeFileSync(join(proj, 'logo.png'), logo)
  const git = (...args) => execFileSync('git', args, { cwd: proj, stdio: 'ignore' })
  git('add', '.')
  git('-c', 'user.email=e2e@aries', '-c', 'user.name=e2e', 'commit', '-qm', 'files')

  await t.request('project.add.request', { cwd: proj })
  await page.getByText('proj-a').first().waitFor()
  const box = page.getByPlaceholder('What should the agent do?')
  await box.fill('Read the readme, please.')
  await box.press('Enter')
  const readRow = page.getByRole('link', { name: 'README.md' }).first()
  await page.getByText('What is here').waitFor({ timeout: 60_000 })
  // The turn's work is one line once done: opened, its Read row.
  await page
    .getByRole('button', { name: /read 1 file/i })
    .first()
    .click()
  await readRow.waitFor({ timeout: 60_000 })
  step('workspace with a Read tool row')

  // ---------------------------------------------------------------- Terminal
  const screen = () => page.locator('[data-terminal][aria-hidden="false"] .xterm-rows')
  const screenText = async () => (await screen().innerText()).replace(/ /g, ' ')
  const waitFor = async (what, test, timeout = 15_000) => {
    const until = Date.now() + timeout
    while (Date.now() < until) {
      if (await test()) return
      await page.waitForTimeout(150)
    }
    throw new Error(`timed out waiting for ${what}`)
  }

  // The terminals' tabs, named "Terminal" or by the shell's title.
  const termTabs = page.getByRole('tablist', { name: 'Terminal' }).getByRole('tab')
  await page.keyboard.press('Meta+J')
  await termTabs.first().waitFor()
  await waitFor('a prompt', async () => /%/.test(await screenText()))
  step('⌘J opens the panel with a shell')
  await page.locator('[data-terminal][aria-hidden="false"] .xterm-screen').click()
  await page.keyboard.type('echo "héllo 中文 $((6*7))"; echo cols=$(tput cols)')
  await page.keyboard.press('Enter')
  await waitFor('the echo', async () => /héllo 中文 42/.test(await screenText()))
  const cols = Number(/cols=(\d+)/.exec(await screenText())?.[1])
  if (!(cols > 80)) throw new Error(`the shell was not told the panel's width (cols=${cols})`)
  step(`typed, Unicode echoed, the shell has ${cols} columns`)
  await t.shot('terminal-1-shell')

  // A prompt's Nerd Font icon (the branch, U+E0A0) drawn from the bundled symbols, not a box.
  await page.keyboard.type("printf '\\ue0a0 main\\n'")
  await page.keyboard.press('Enter')
  await waitFor('the icon', async () => /\ue0a0 main/.test(await screenText()))
  const faces = await page.evaluate(
    async () => (await document.fonts.load('13px "Symbols Nerd Font Mono"', '\ue0a0')).length,
  )
  if (!faces) throw new Error('the bundled Nerd Font symbols did not load')
  step('a Nerd Font icon has its glyph')
  await t.shot('terminal-1b-nerd-font')

  await page.getByRole('button', { name: 'New terminal' }).click()
  await termTabs.nth(1).waitFor()
  await waitFor('a second prompt', async () => /%/.test(await screenText()))
  await page.keyboard.type('echo second-$((1+1))')
  await page.keyboard.press('Enter')
  await waitFor('the second echo', async () => /second-2/.test(await screenText()))
  await termTabs.nth(0).click()
  await waitFor('the first screen back', async () => /héllo 中文 42/.test(await screenText()))
  step('two terminals as tabs, each its own screen')
  await t.shot('terminal-2-tabs')

  await termTabs.nth(1).getByRole('button', { name: 'Close terminal' }).click()
  await termTabs.nth(1).waitFor({ state: 'detached' })
  await page.keyboard.press('Control+Backquote')
  await page.locator('[data-panel="terminal"]').waitFor({ state: 'detached' })
  await page.keyboard.press('Meta+J')
  await waitFor('the replay', async () => /héllo 中文 42/.test(await screenText()))
  step('closed a tab; ⌃` hid the panel; ⌘J showed it again with the screen replayed')

  // ------------------------------------------------------------------ Files
  await page.keyboard.press('Meta+J')
  await page.keyboard.press('Meta+Shift+F')
  const tree = page.getByRole('tree', { name: 'Files' })
  const item = (path) => tree.locator(`[data-path="${path}"]`)
  await item('README.md').waitFor()
  await item('src').click()
  await item('src/hello.ts').waitFor()
  step('⇧⌘F opens the tree; a folder opens in place')
  await t.shot('files-1-tree')

  // Keyboard: down to hello.ts, Enter opens it.
  await item('src').focus()
  await page.keyboard.press('ArrowDown')
  await page.keyboard.press('Enter')
  const editor = page.locator('.cm-content:not([data-testid=composer])')
  await editor.waitFor()
  await page.getByText('A greeting').waitFor()
  step('keyboard opened src/hello.ts in the editor')
  await editor.click()
  await page.keyboard.press('Meta+ArrowDown')
  await page.keyboard.type('export const answer = 42\n')
  await page.getByText('Unsaved').waitFor()
  await t.shot('files-2-editor-dirty')
  await page.keyboard.press('Meta+S')
  await page.getByText('Unsaved').waitFor({ state: 'detached' })
  const saved = readFileSync(join(proj, 'src', 'hello.ts'), 'utf8')
  if (!saved.includes('export const answer = 42')) throw new Error(`not saved: ${saved}`)
  step('⌘S saved the edit to disk')

  // Someone else writes the file: the next save is refused, then overwritten.
  writeFileSync(join(proj, 'src', 'hello.ts'), '// changed elsewhere\n')
  const later = new Date(Date.now() + 5000)
  utimesSync(join(proj, 'src', 'hello.ts'), later, later)
  await editor.click()
  await page.keyboard.type('// mine\n')
  await page.keyboard.press('Meta+S')
  await page.getByText(/changed on disk since you opened it/).waitFor()
  await t.shot('files-3-conflict')
  if (readFileSync(join(proj, 'src', 'hello.ts'), 'utf8') !== '// changed elsewhere\n')
    throw new Error('a conflicting save went through')
  await page.getByRole('button', { name: 'Overwrite' }).click()
  await page.getByText(/changed on disk since you opened it/).waitFor({ state: 'detached' })
  if (!readFileSync(join(proj, 'src', 'hello.ts'), 'utf8').includes('// mine'))
    throw new Error('overwrite did not save')
  step('a save after a change on disk was refused; Overwrite wrote it')

  // A UTF-8 file with a non-ASCII name.
  await item('notes-中文.md').click()
  await page.getByText('日本語').waitFor()
  step('a Unicode file opened as text')

  // The image.
  await item('logo.png').click()
  const img = page.locator('[data-pane="file"] img')
  await img.waitFor()
  await waitFor('the image', () => img.evaluate((el) => el.complete && el.naturalWidth === 24))
  step('the PNG previewed at its size')
  await t.shot('files-4-image')

  // Download, through a save dialog answered here.
  const downloads = mkdtempSync(join(tmpdir(), 'aries-e2e-dl-'))
  const target = join(downloads, 'logo-copy.png')
  await app.evaluate(({ dialog }, path) => {
    dialog.showSaveDialog = async () => ({ canceled: false, filePath: path })
  }, target)
  await page.getByRole('button', { name: 'Download…' }).click()
  await page.getByText('Downloaded “logo.png”').waitFor()
  if (!readFileSync(target).equals(logo)) throw new Error('the download is not the file')
  step('downloaded logo.png byte for byte')

  // Context menu: duplicate, rename, delete; new file and folder.
  await item('README.md').click({ button: 'right' })
  await page.getByRole('menuitem', { name: 'Duplicate' }).click()
  await item('README copy.md').waitFor()
  await item('README copy.md').click({ button: 'right' })
  await t.shot('files-5-menu')
  await page.getByRole('menuitem', { name: /Rename/ }).click()
  const name = page.getByRole('dialog').locator('input')
  await name.fill('NOTES.md')
  await page.getByRole('dialog').getByRole('button', { name: 'Save' }).click()
  await item('NOTES.md').waitFor()
  if (!existsSync(join(proj, 'NOTES.md'))) throw new Error('rename did not happen on disk')
  await item('NOTES.md').click({ button: 'right' })
  await page.getByRole('menuitem', { name: /Delete/ }).click()
  await t.shot('files-6-delete')
  await page.getByRole('alertdialog').getByRole('button', { name: 'Delete' }).click()
  await item('NOTES.md').waitFor({ state: 'detached' })
  if (existsSync(join(proj, 'NOTES.md'))) throw new Error('delete did not happen on disk')
  step('duplicated, renamed and deleted through the context menu')

  await item('src').click({ button: 'right' })
  await page.getByRole('menuitem', { name: /New folder/ }).click()
  await page.getByRole('dialog').locator('input').fill('docs')
  await page.getByRole('dialog').getByRole('button', { name: 'Save' }).click()
  await item('src/docs').waitFor()
  if (!statSync(join(proj, 'src', 'docs')).isDirectory()) throw new Error('no folder made')
  await item('src/docs').click({ button: 'right' })
  await page.getByRole('menuitem', { name: /New file/ }).click()
  await page.getByRole('dialog').locator('input').fill('todo.txt')
  await page.getByRole('dialog').getByRole('button', { name: 'Save' }).click()
  await page.getByRole('tab', { name: /todo\.txt/ }).waitFor()
  if (!existsSync(join(proj, 'src', 'docs', 'todo.txt'))) throw new Error('no file made')
  step('new folder and new file (opened in a tab)')

  // ---------------------------------------------------- From the conversation
  // Back to the conversation: its tab leads the strip.
  await page.getByRole('tablist', { name: 'Tabs' }).getByRole('tab').first().click()
  await readRow.click()
  await page.getByRole('tab', { name: /README\.md/ }).waitFor()
  await page.locator('.cm-content:not([data-testid=composer])').getByText('# A').waitFor()
  step("the Read row's path opened README.md")
  await page.keyboard.press('Meta+J')
  await waitFor('the terminal', async () => /héllo 中文 42/.test(await screenText()))
  await t.shot('terminal-3-together')

  // Dark.
  await page.emulateMedia({ colorScheme: 'dark' })
  await page.waitForTimeout(400)
  await page.getByRole('tab', { name: /hello\.ts/ }).click()
  await page.waitForTimeout(300)
  await t.shot('terminal-4-dark')
  await page.emulateMedia({ colorScheme: 'light' })

  if (t.errors.length) throw new Error(`Errors in the page:\n${t.errors.join('\n')}`)
  console.log('terminal e2e: ok')
} catch (error) {
  console.log('layout:', await page.evaluate(() => localStorage.getItem('aries.layout')).catch(() => '?'))
  await t.shot('terminal-failure').catch(() => {})
  throw error
} finally {
  await t.close()
}
