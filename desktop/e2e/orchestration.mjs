// End-to-end Electron test of lightweight multi-provider orchestration:
//   1. /btw read-only side chat + Quote to main
//   2. Cross-provider cohort delegation (claude -> 2x codex worktree workers)
//   3. WorkTracks Managed Workers board + WorkerView + Apply changes
//   4. Review with… button in Changes panel + read-only reviewer + Send to fix
//   5. Structured in-place Handoff (claude -> codex) + handoff timeline divider
//   6. Global Needs you (Decisions) inbox page
//   npm run build && node e2e/orchestration.mjs
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { launch } from './harness.mjs'

const desktop = join(dirname(fileURLToPath(import.meta.url)), '..')
const realService = process.env.ARIES_SERVICE_BIN || join(desktop, '..', 'target', 'debug', 'aries-service')

const mockBin = mkdtempSync(join(tmpdir(), 'aries-e2e-orch-bin-'))
const install = (name, body) => {
  const path = join(mockBin, name)
  writeFileSync(path, body)
  chmodSync(path, 0o700)
  return path
}

// Service wrapper that pins mockBin + target/debug at the front of PATH.
const serviceWrapper = install(
  'aries-service',
  `#!/bin/sh
export PATH="${mockBin}:${dirname(realService)}:$PATH"
exec "${realService}" "$@"
`,
)

// Mock Claude CLI (stream-json)
install(
  'claude',
  `#!/bin/sh
if [ "$1" = "--version" ]; then echo "2.1.0 (Claude Code)"; exit 0; fi
say() { printf '%s\\n' "$1"; }
say '{"type":"system","subtype":"init","session_id":"claude-e2e-1"}'
while IFS= read -r line; do
  case "$line" in
    *'"type":"control_request"'*)
      rid=$(printf '%s' "$line" | sed -n 's/.*"request_id":"\\([^"]*\\)".*/\\1/p')
      say "{\\"type\\":\\"control_response\\",\\"response\\":{\\"subtype\\":\\"success\\",\\"request_id\\":\\"$rid\\",\\"response\\":{\\"commands\\":[]}}}"
      ;;
    *'"type":"user"'*)
      if printf '%s' "$line" | grep -q "DELEGATE_COHORT"; then
        aries-service delegate --to codex --group g1 --label w1 "Edit worker1" >/dev/null
        aries-service delegate --to codex --group g1 --label w2 "Edit worker2" >/dev/null
        say '{"type":"assistant","message":{"content":[{"type":"text","text":"Dispatched two isolated Codex workers (w1, w2)."}]}}'
      elif printf '%s' "$line" | grep -q "DELEGATE_LIVE_REVIEW"; then
        aries-service delegate --to codex --role reviewer --label "Codex Review" "LIVE_REVIEW_SLOW" >/dev/null
        say '{"type":"assistant","message":{"content":[{"type":"text","text":"Dispatched read-only reviewer; waiting for automatic wakeup."}]}}'
      elif printf '%s' "$line" | grep -q "Aries Worker Results"; then
        if printf '%s' "$line" | grep -q "Live review complete"; then
          say '{"type":"assistant","message":{"content":[{"type":"text","text":"Received reviewer callback automatically and verified all findings."}]}}'
        else
          say '{"type":"assistant","message":{"content":[{"type":"text","text":"Synthesized both Codex workers cleanly."}]}}'
        fi
      elif printf '%s' "$line" | grep -qE "Side Chat|Side Question"; then
        say '{"type":"assistant","message":{"content":[{"type":"text","text":"README.md contains the heading # A."}]}}'
      elif printf '%s' "$line" | grep -qiE "Cross-Model Review|uncommitted changes"; then
        say '{"type":"assistant","message":{"content":[{"type":"text","text":"Review finding: worker1.txt looks clean; consider adding a doc comment."}]}}'
      else
        say '{"type":"assistant","message":{"content":[{"type":"text","text":"Claude analyzed the repository and proposed a cache design."}]}}'
      fi
      say '{"type":"result","subtype":"success","session_id":"claude-e2e-1"}'
      ;;
  esac
done
`,
)

// Mock Codex CLI (app-server JSON-RPC)
install(
  'codex',
  `#!/bin/sh
if [ "$1" = "--version" ]; then echo "codex-cli 0.99.0"; exit 0; fi
case " $* " in *" app-server "*) ;; *) exit 0 ;; esac
say() { printf '%s\\n' "$1"; }
while IFS= read -r line; do
  id=$(printf '%s' "$line" | sed -n 's/.*"id":\\([0-9]*\\).*/\\1/p')
  case "$line" in
    *'"method":"initialize"'*) say "{\\"id\\":$id,\\"result\\":{}}" ;;
    *'"method":"thread/start"'*)
      case "$line" in
        *'"ephemeral":true'*) say "{\\"id\\":$id,\\"result\\":{\\"thread\\":{\\"id\\":\\"codex-e2e-ephemeral\\"}}}" ;;
        *) say "{\\"id\\":$id,\\"result\\":{\\"thread\\":{\\"id\\":\\"codex-e2e-1\\"}}}" ;;
      esac ;;
    *'"method":"thread/name/set"'*) say "{\\"id\\":$id,\\"result\\":{}}" ;;
    *'"method":"skills/list"'*) say "{\\"id\\":$id,\\"result\\":{\\"data\\":[]}}" ;;
    *'"method":"thread/resume"'*) say "{\\"id\\":$id,\\"result\\":{\\"thread\\":{\\"id\\":\\"codex-e2e-1\\"}}}" ;;
    *'"method":"turn/start"'*)
      if printf '%s' "$line" | grep -q '"threadId":"codex-e2e-ephemeral"'; then
        reply="Design the cache layer"
      else
        reply="Codex picked up the handoff and completed cleanly."
        if printf '%s' "$line" | grep -q "Edit worker1"; then
          printf 'from-worker-1\\n' > worker1.txt
          reply="Implemented worker1.txt in isolated worktree."
        elif printf '%s' "$line" | grep -q "Edit worker2"; then
          printf 'from-worker-2\\n' > worker2.txt
          reply="Implemented worker2.txt in isolated worktree."
        elif printf '%s' "$line" | grep -q "LIVE_REVIEW_SLOW"; then
          say "{\\"id\\":$id,\\"result\\":{\\"turn\\":{\\"id\\":\\"turn-live\\"}}}"
          say '{"method":"turn/started","params":{"turn":{"id":"turn-live"}}}'
          say '{"method":"item/started","params":{"item":{"type":"commandExecution","id":"c1","command":"git diff --stat","status":"inProgress"}}}'
          sleep 3
          say '{"method":"item/completed","params":{"item":{"type":"commandExecution","id":"c1","command":"git diff --stat","status":"completed"}}}'
          reply="Live review complete: no blocking defects found."
          say '{"method":"item/started","params":{"item":{"type":"agentMessage","id":"m1","text":""}}}'
          say "{\\"method\\":\\"item/agentMessage/delta\\",\\"params\\":{\\"itemId\\":\\"m1\\",\\"delta\\":\\"$reply\\"}}"
          say "{\\"method\\":\\"item/completed\\",\\"params\\":{\\"item\\":{\\"type\\":\\"agentMessage\\",\\"id\\":\\"m1\\",\\"text\\":\\"$reply\\"}}}"
          say '{"method":"turn/completed","params":{"turn":{"id":"turn-live","status":"completed"}}}'
          continue
        elif printf '%s' "$line" | grep -qiE "Cross-Model Review|uncommitted changes"; then
          reply="Codex Review: worker1.txt looks good; no blocking issues found."
        fi
      fi
      say "{\\"id\\":$id,\\"result\\":{\\"turn\\":{\\"id\\":\\"turn-1\\"}}}"
      say '{"method":"turn/started","params":{"turn":{"id":"turn-1"}}}'
      say '{"method":"item/started","params":{"item":{"type":"agentMessage","id":"m1","text":""}}}'
      say "{\\"method\\":\\"item/agentMessage/delta\\",\\"params\\":{\\"itemId\\":\\"m1\\",\\"delta\\":\\"$reply\\"}}"
      say "{\\"method\\":\\"item/completed\\",\\"params\\":{\\"item\\":{\\"type\\":\\"agentMessage\\",\\"id\\":\\"m1\\",\\"text\\":\\"$reply\\"}}}"
      say '{"method":"turn/completed","params":{"turn":{"id":"turn-1","status":"completed"}}}'
      ;;
  esac
done
`,
)

const t = await launch({
  serviceBin: serviceWrapper,
  files: {
    '.codex/auth.json': JSON.stringify({ tokens: { access_token: 'mock-codex-token' } }),
  },
})
const { page } = t
let stepIdx = 0
const shot = (name) => t.shot(`orch-${String(++stepIdx).padStart(2, '0')}-${name}`)
const composer = () =>
  page
    .getByPlaceholder('What should the agent do?')
    .or(page.getByRole('textbox', { name: 'Message' }))
    .first()

const step = async (name, fn) => {
  const s = Date.now()
  process.stdout.write(`${name}… `)
  await fn()
  console.log(`ok (${((Date.now() - s) / 1000).toFixed(1)}s)`)
}

try {
  await step('setup workspace + initial claude turn', async () => {
    await t.request('project.add.request', { cwd: t.project })
    await page.getByText('proj-a').first().waitFor({ timeout: 20_000 })
    const box = composer()
    await box.fill('Design the cache layer')
    await box.press('Enter')
    await page.getByText('Claude analyzed the repository').first().waitFor({ timeout: 30_000 })
  })

  await step('slash autocomplete surfaces /handoff, /delegate, /review-with, /btw + /delegate dialog', async () => {
    const box = composer()
    await box.click()
    await box.fill('/')
    await page.getByText('/handoff').first().waitFor({ timeout: 10_000 })
    await page.getByText('/delegate').first().waitFor({ timeout: 10_000 })
    await page.getByText('/review-with').first().waitFor({ timeout: 10_000 })
    await page.getByText('/btw').first().waitFor({ timeout: 10_000 })
    await shot('slash-orchestration-menu')
    await box.fill('/delegate Write auth tests')
    await box.press('Enter')
    const dlg = page.getByTestId('delegate-dialog')
    await dlg.waitFor({ timeout: 10_000 })
    // Signed-in partner Codex is pre-selected ahead of unsigned-in providers.
    await dlg.getByRole('button', { name: /Delegate to Codex/i }).waitFor({ timeout: 5_000 })
    await shot('delegate-dialog')
    await dlg.getByRole('button', { name: 'Cancel' }).click()
    await dlg.waitFor({ state: 'hidden', timeout: 5_000 })
  })

  await step('/btw side chat in right workspace + quote to main', async () => {
    const box = composer()
    await box.fill('/btw What is in README.md?')
    await box.press('Enter')
    const panel = page.getByTestId('workers-panel')
    await panel.waitFor({ timeout: 20_000 })
    await panel.getByText('README.md contains the heading # A.').first().waitFor({ timeout: 30_000 })
    // Main conversation stays visible side-by-side beside the right workspace!
    await page.getByText('Claude analyzed the repository').first().waitFor({ timeout: 10_000 })
    await shot('side-chat-worker-view')
    await panel.getByRole('button', { name: 'Quote to main' }).click()
  })

  await step(
    'live delegated reviewer shows in main conversation + Summary and wakes parent automatically',
    async () => {
      const box = composer()
      await box.fill('DELEGATE_LIVE_REVIEW')
      await box.press('Enter')
      const liveWorkers = page.getByTestId('live-workers')
      await liveWorkers.waitFor({ timeout: 20_000 })
      await liveWorkers.getByText('Codex Review').first().waitFor({ timeout: 10_000 })
      await liveWorkers.getByText('Auto-delivers to main').first().waitFor({ timeout: 10_000 })
      const trigger = page.getByTestId('session-inspector-trigger')
      await trigger.click()
      const inspector = page.getByTestId('session-inspector')
      await inspector.waitFor({ timeout: 10_000 })
      await inspector.getByTestId('inspector-waiting-workers').waitFor({ timeout: 10_000 })
      await shot('live-worker-in-main-and-summary')
      // Close inspector so subsequent steps start from clean state.
      await trigger.click()
      await inspector.waitFor({ state: 'hidden', timeout: 5_000 })
      // Reviewer finishes and automatically wakes the parent conversation!
      await page.getByText('Received reviewer callback automatically').first().waitFor({ timeout: 30_000 })
      await liveWorkers.waitFor({ state: 'hidden', timeout: 10_000 })
    },
  )

  await step('cross-provider cohort delegation + workers board + apply worktree', async () => {
    const box = composer()
    await box.fill('DELEGATE_COHORT')
    await box.press('Enter')
    await page.getByText('Synthesized both Codex workers cleanly.').first().waitFor({ timeout: 45_000 })
    const workersTray = page.getByRole('button', { name: /Workers ·/ }).first()
    await workersTray.waitFor({ timeout: 15_000 })
    await workersTray.click()
    await page.getByRole('button', { name: /w1/ }).first().waitFor({ timeout: 10_000 })
    await shot('delegation-workers-board')
    await page.getByRole('button', { name: /w1/ }).first().click()
    const panel = page.getByTestId('workers-panel')
    await panel.getByText('Implemented worker1.txt in isolated worktree.').first().waitFor({ timeout: 20_000 })
    await shot('worker-view-worktree')
    await panel.getByRole('button', { name: 'Apply changes' }).click()
    await page.waitForTimeout(800)
    if (!existsSync(join(t.project, 'worker1.txt'))) {
      throw new Error('worker1.txt was not applied to main project directory')
    }
    const content = readFileSync(join(t.project, 'worker1.txt'), 'utf8')
    if (content.trim() !== 'from-worker-1') throw new Error(`unexpected worker1.txt content: ${content}`)
  })

  await step('Review with… cross-model reviewer', async () => {
    await page.getByRole('button', { name: 'Open a panel' }).click()
    await page.getByRole('menuitem', { name: /Changes/i }).click()
    await page.getByRole('button', { name: 'Review with…' }).first().waitFor({ timeout: 15_000 })
    await page.getByRole('button', { name: 'Review with…' }).first().click()
    await shot('review-with-menu')
    await page
      .getByRole('button', { name: /Codex.*2nd opinion/i })
      .first()
      .click()
    const panel = page.getByTestId('workers-panel')
    await panel.getByText('Codex Review: worker1.txt looks good').first().waitFor({ timeout: 30_000 })
    await shot('reviewer-worker-view')
    await panel.getByRole('button', { name: 'Send to fix' }).click()
  })

  await step('in-place handoff (claude -> codex) + timeline divider + stacked marks', async () => {
    const box = composer()
    await box.fill('/handoff ')
    await box.press('Enter')
    const dialog = page.getByTestId('handoff-dialog')
    await dialog.waitFor({ timeout: 15_000 })
    await page.waitForTimeout(500)
    await dialog.getByRole('button', { name: /Codex/i }).first().click()
    await shot('handoff-dialog')
    await dialog.getByRole('button', { name: /Switch to Codex/i }).click()
    await page.getByTestId('handoff-divider').first().waitFor({ timeout: 15_000 })
    const box2 = composer()
    await box2.fill('Continue implementing the cache')
    await box2.press('Enter')
    await page.getByText('Codex picked up the handoff and completed cleanly.').first().waitFor({ timeout: 30_000 })
    // Verify sidebar row shows stacked provider marks (claude -> codex = count 2)
    await page.locator('[data-testid="provider-stack"][data-count="2"]').first().waitFor({ timeout: 10_000 })
    await shot('timeline-after-handoff')
  })

  await step(
    'top-right floating SessionInspector (overlay & pinned adaptive modes) + sidebar tree toggle',
    async () => {
      const trigger = page.getByTestId('session-inspector-trigger')
      const inspector = page.getByTestId('session-inspector')

      // Explorer is currently open on the 1280px viewport (narrow conversation pane -> temporary overlay mode).
      await trigger.click()
      await inspector.waitFor({ timeout: 10_000 })
      if ((await inspector.getAttribute('data-summary-mode')) !== 'overlay') {
        throw new Error('expected overlay mode while right Explorer makes conversation pane narrow')
      }
      await inspector.getByTestId('inspector-workers').waitFor({ timeout: 10_000 })
      // Escape never closes the floating Summary card.
      await page.keyboard.press('Escape')
      await inspector.waitFor({ state: 'visible', timeout: 3_000 })
      // Clicking outside auto-hides the temporary overlay.
      await composer().click()
      await inspector.waitFor({ state: 'hidden', timeout: 5_000 })

      // Close the right Explorer so the conversation pane has room for pinned floating mode.
      await page.getByRole('button', { name: 'Toggle explorer' }).click()
      await trigger.click()
      await inspector.waitFor({ state: 'visible', timeout: 10_000 })
      if ((await inspector.getAttribute('data-summary-mode')) !== 'pinned') {
        throw new Error('expected pinned mode when conversation pane has enough room')
      }
      await shot('session-inspector-card')
      // Pressing Escape or clicking elsewhere keeps the pinned Summary card open.
      await page.keyboard.press('Escape')
      await inspector.waitFor({ state: 'visible', timeout: 3_000 })

      // Switch subtasks display to Sidebar tree via Organize menu (pinned Summary stays open)
      await page.getByRole('button', { name: 'Organize sidebar' }).click()
      await page.getByRole('menuitem', { name: 'Subtasks' }).hover()
      await page.getByRole('menuitem', { name: 'Sidebar tree' }).click()
      await page.getByTestId('sidebar-worker-tree').first().waitFor({ timeout: 10_000 })
      await inspector.waitFor({ state: 'visible', timeout: 3_000 })
      await shot('sidebar-tree-mode')

      // Opening right Explorer auto-hides the pinned card; closing Explorer auto-restores it.
      await page.getByRole('button', { name: 'Toggle explorer' }).click()
      await inspector.waitFor({ state: 'hidden', timeout: 5_000 })
      await page.getByRole('button', { name: 'Toggle explorer' }).click()
      await inspector.waitFor({ state: 'visible', timeout: 5_000 })

      // Clicking the trigger again closes the pinned Summary card.
      await trigger.click()
      await inspector.waitFor({ state: 'hidden', timeout: 5_000 })
    },
  )

  await step('Needs you (Decisions) global inbox page', async () => {
    await page
      .getByRole('button', { name: /Needs you/i })
      .first()
      .click()
    const decisionsPage = page.getByTestId('decisions-page')
    await decisionsPage.waitFor({ timeout: 10_000 })
    await decisionsPage.getByText('w2').first().waitFor({ timeout: 10_000 })
    await shot('needs-you-page')
  })

  if (t.errors.length) {
    throw new Error(`Console/page errors detected:\n${t.errors.join('\n')}`)
  }
  console.log('orchestration e2e: ALL PASSED')
} finally {
  await t.close()
  rmSync(mockBin, { recursive: true, force: true })
}
