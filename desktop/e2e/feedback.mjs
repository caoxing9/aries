// Reporting an issue with files: a screenshot pasted, a log picked, a
// program refused; submitted through the real relay (`relay/`, built here)
// to a stand-in for GitHub's API. The issue links the files, and the relay
// serves them back as they were.
//   pnpm run build && node e2e/feedback.mjs
import { execFileSync, spawn } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { launch } from './harness.mjs'

const relayDir = join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'relay')
const check = (ok, what) => {
  if (!ok) throw new Error(`feedback: ${what}`)
  console.log(`  ok  ${what}`)
}

/** A free port on this machine. */
const freePort = () =>
  new Promise((resolve) => {
    const s = createServer().listen(0, '127.0.0.1', () => {
      const { port } = s.address()
      s.close(() => resolve(port))
    })
  })

// GitHub's API, standing in: every issue asked for is kept and numbered.
const issues = []
const github = createServer((req, res) => {
  let body = ''
  req.on('data', (c) => (body += c))
  req.on('end', () => {
    issues.push({ path: req.url, auth: req.headers.authorization, ...JSON.parse(body || '{}') })
    res.writeHead(201, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ html_url: `https://github.com/o/r/issues/${issues.length}` }))
  })
})
await new Promise((r) => github.listen(0, '127.0.0.1', r))

execFileSync('cargo', ['build', '--manifest-path', join(relayDir, 'Cargo.toml')], { stdio: 'inherit' })
const state = mkdtempSync(join(tmpdir(), 'aries-relay-e2e-'))
const port = await freePort()
const relay = spawn(join(relayDir, 'target', 'debug', 'aries-relay'), [`127.0.0.1:${port}`], {
  env: {
    ...process.env,
    RELAY_STATE_DIR: state,
    FEEDBACK_GITHUB_TOKEN: 'e2e-token',
    FEEDBACK_GITHUB_API: `http://127.0.0.1:${github.address().port}`,
    FEEDBACK_REPO: 'o/r',
  },
  stdio: 'inherit',
})
await new Promise((r) => setTimeout(r, 500))

const t = await launch({ env: { ARIES_LANG: 'zh', ARIES_FEEDBACK_URL: `ws://127.0.0.1:${port}/feedback` } })
const { page } = t
try {
  await page.getByTestId('sidebar-footer').getByRole('button', { name: '更多' }).click()
  await page.getByRole('menuitem', { name: '反馈' }).click()
  const dialog = page.getByTestId('report-issue')
  await dialog.waitFor()
  await page.getByPlaceholder('标题，一句话').fill('附件测试')
  await page.getByPlaceholder('发生了什么').fill('截图里的按钮错位了')

  // A screenshot pasted (as ⌘V of a copied screenshot gives it), into the field being typed in.
  const png = await page.screenshot()
  await page.getByPlaceholder('发生了什么').evaluate((el, b64) => {
    const bytes = Uint8Array.from(atob(b64), (c) => c.charCodeAt(0))
    const dt = new DataTransfer()
    dt.items.add(new File([bytes], 'image.png', { type: 'image/png' }))
    el.dispatchEvent(new ClipboardEvent('paste', { bubbles: true, cancelable: true, clipboardData: dt }))
  }, png.toString('base64'))
  await page.getByTestId('report-attachments').locator('img').waitFor()
  check(
    (await page.getByPlaceholder('发生了什么').inputValue()) === '截图里的按钮错位了',
    'pasting a picture leaves the text as it was',
  )

  // A log and a program picked: the log attached, the program refused.
  const dir = mkdtempSync(join(tmpdir(), 'aries-feedback-files-'))
  writeFileSync(join(dir, 'aries.log'), 'INFO started\nERROR it broke\n')
  writeFileSync(join(dir, 'tool.zip'), Buffer.from([0x50, 0x4b, 3, 4]))
  await dialog.locator('input[type=file]').setInputFiles([join(dir, 'aries.log'), join(dir, 'tool.zip')])
  await page.getByText('aries.log').waitFor()
  await page.getByText('tool.zip 不能附上').waitFor()
  check(true, 'a log is attached, a zip is refused with why')
  await page.getByText('「在 GitHub 打开」带不上附件').waitFor()
  await t.shot('feedback-attachments')

  await page.getByRole('button', { name: '提交', exact: true }).click()
  await page.getByText('已提交').first().waitFor({ timeout: 30_000 })
  await t.shot('feedback-filed')
  check(issues.length === 1 && issues[0].path === '/repos/o/r/issues', 'one issue filed through the relay')
  const body = issues[0].body
  const image = body.match(/!\[image\.png\]\((http:\/\/[^)]+\.png)\)/)?.[1]
  const log = body.match(/\[aries\.log\]\((http:\/\/[^)]+\.txt)\)/)?.[1]
  check(
    image && log && body.indexOf('## Attachments') < body.indexOf('_Reported from Aries_'),
    'the issue shows the picture and links the log',
  )
  const served = Buffer.from(await (await fetch(image)).arrayBuffer())
  check(served.equals(png), 'the relay serves the picture as it was pasted')
  check((await (await fetch(log)).text()) === 'INFO started\nERROR it broke\n', 'and the log')
  const errors = t.errors.filter((e) => !/favicon/.test(e))
  check(errors.length === 0, `no errors in the page${errors.length ? `: ${errors.join('; ')}` : ''}`)
  rmSync(dir, { recursive: true, force: true })
  console.log('ok')
} finally {
  await t.close()
  relay.kill()
  github.close()
  rmSync(state, { recursive: true, force: true })
}
