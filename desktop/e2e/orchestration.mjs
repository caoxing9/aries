import assert from 'node:assert/strict'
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

const serviceWrapper = install(
  'aries-service',
  `#!/bin/sh
export PATH="${mockBin}:${dirname(realService)}:$PATH"
exec "${realService}" "$@"
`,
)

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
        elif printf '%s' "$line" | grep -q "Cache expiry check passed"; then
          say '{"type":"assistant","message":{"content":[{"type":"text","text":"I verified the Codex cache expiry finding."}]}}'
        elif printf '%s' "$line" | grep -q "user-worker1.txt"; then
          say '{"type":"assistant","message":{"content":[{"type":"text","text":"Noted user-delegated worker 1 completion."}]}}'
        elif printf '%s' "$line" | grep -q "user-worker2.txt"; then
          say '{"type":"assistant","message":{"content":[{"type":"text","text":"Noted user-delegated worker 2 completion."}]}}'
        else
          w1id=$(printf '%s' "$line" | sed -n 's/.*w1 (.\\([0-9a-f-]*\\).).*/\\1/p')
          if [ -n "$w1id" ]; then
            aries-service worker apply "$w1id" >/dev/null 2>&1 || true
          fi
          say '{"type":"assistant","message":{"content":[{"type":"text","text":"Synthesized both Codex workers cleanly."}]}}'
        fi
      elif printf '%s' "$line" | grep -q "Saved Aries role references: @auditor"; then
        aries-service delegate --to @auditor --label "Audit cache expiry" "Review this fix for stale cache entries" >/dev/null
        say '{"type":"assistant","message":{"content":[{"type":"text","text":"Delegated cache expiry audit to @auditor."}]}}'
      elif printf '%s' "$line" | grep -qE "Side Chat|Side Question|What is in README.md"; then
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
        if printf '%s' "$line" | grep -q "Continue implementing the cache"; then
          reply="Codex picked up the handoff and completed cleanly."
        elif printf '%s' "$line" | grep -q "Edit worker1"; then
          printf 'from-worker-1\\n' > worker1.txt
          reply="Implemented worker1.txt in isolated worktree."
        elif printf '%s' "$line" | grep -q "Edit worker2"; then
          printf 'from-worker-2\\n' > worker2.txt
          reply="Implemented worker2.txt in isolated worktree."
        elif printf '%s' "$line" | grep -q "Edit user-worker-1"; then
          printf 'from-user-worker-1\\n' > user-worker1.txt
          reply="Implemented user-worker1.txt in isolated worktree."
        elif printf '%s' "$line" | grep -q "Edit user-worker-2"; then
          printf 'from-user-worker-2\\n' > user-worker2.txt
          reply="Implemented user-worker2.txt in isolated worktree."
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
        elif printf '%s' "$line" | grep -q "What is in README.md"; then
          reply="README.md contains the heading # A."
        elif printf '%s' "$line" | grep -qiE "Cross-Model Review|uncommitted changes"; then
          reply="Codex Review: worker1.txt looks good; no blocking issues found."
        elif printf '%s' "$line" | grep -q "Review this fix for stale cache entries"; then
          reply="Cache expiry check passed."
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
  width: 1360,
  serviceBin: serviceWrapper,
  providers: {
    codex: {
      models: [
        { id: 'fast', label: 'Fast', isDefault: true, thinkingOptions: [] },
        {
          id: 'thorough',
          label: 'Thorough',
          defaultThinkingOptionId: 'medium',
          thinkingOptions: [
            { id: 'medium', label: 'Medium' },
            { id: 'high', label: 'High' },
          ],
        },
      ],
    },
  },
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

  await step('conversation actions omit manual orchestration', async () => {
    await page.getByTestId('title-menu').click()
    const menu = page.getByTestId('where-menu')
    await menu.waitFor({ timeout: 10_000 })
    if (await menu.getByText(/Handoff to another model|Delegate subtask/).count()) {
      throw new Error('Unexpected manual orchestration actions')
    }
    await page.keyboard.press('Escape')
    await menu.waitFor({ state: 'hidden' })
    if (await page.getByRole('button', { name: /Ask another model|Implement in clean conversation/ }).count()) {
      throw new Error('Unexpected manual message actions')
    }
  })

  await step('slash menu offers /btw while typed /delegate still opens the dialog', async () => {
    const box = composer()
    await box.click()
    await box.fill('/')
    await page.getByText('/btw', { exact: true }).first().waitFor({ timeout: 10_000 })
    for (const label of ['/handoff', '/delegate', '/review-with']) {
      if (await page.getByText(label, { exact: true }).count()) throw new Error('Unexpected suggestion: ' + label)
    }
    await shot('slash-orchestration-menu')
    await box.fill('/delegate Write auth tests')
    await box.press('Enter')
    const dlg = page.getByTestId('delegate-dialog')
    await dlg.waitFor({ timeout: 10_000 })
    await dlg.getByRole('button', { name: /Delegate to Codex/i }).waitFor({ timeout: 5_000 })
    await shot('delegate-dialog')
    await dlg.getByRole('button', { name: 'Cancel' }).click()
    await dlg.waitFor({ state: 'hidden', timeout: 5_000 })
  })

  await step('a bare @codex keeps the draft without opening a delegation dialog', async () => {
    const box = composer()
    await box.fill('@codex ')
    await box.press('Enter')
    await page.getByText('Add a prompt after @model', { exact: true }).first().waitFor({ timeout: 5_000 })
    if ((await box.textContent()).trim() !== '@codex') throw new Error('Lost the mention draft')
    if (await page.getByTestId('delegate-dialog').count()) throw new Error('Unexpected delegation dialog')
  })

  await step('@codex uses the provider mode even when the prompt asks for a review', async () => {
    const box = composer()
    const task = 'Review this fix for stale cache entries'
    await box.fill(`@codex ${task}`)
    await box.press('Enter')
    await page.getByText('I verified the Codex cache expiry finding.').first().waitFor({ timeout: 30_000 })
    const { entries } = await t.request('fetch_agents_request', { page: { limit: 50 } })
    const mentions = entries.filter((agent) => agent.lineage?.userMention)
    const [worker] = mentions
    if (mentions.length !== 1 || worker.provider !== 'codex' || worker.lineage.mentionTask !== task) {
      throw new Error('Expected one Codex worker with the original task')
    }
    if (worker.lineage.isolation !== 'worktree' || worker.currentModeId !== 'auto' || !worker.lineage.notifyParent) {
      throw new Error('Expected the normal Codex permission mode with automatic delivery')
    }
  })

  const roles = async () => (await t.request('get_daemon_config_request')).config.orchestration.roles
  const bindRoles = (roles) => t.request('set_daemon_config_request', { config: { orchestration: { roles } } })
  const openRoles = async () => {
    await page.keyboard.press('Meta+,')
    await page.getByRole('navigation', { name: 'Settings' }).getByRole('button', { name: 'Roles', exact: true }).click()
  }
  const returnToChat = async () => {
    await page
      .locator('[data-testid="conversation-row"], [data-testid="workspace-row"]')
      .first()
      .locator('button.text-left')
      .first()
      .click({ timeout: 7000 })
    await composer().waitFor({ timeout: 7000 })
  }
  await step('delete all four presets and restore missing roles without overriding a new binding', async () => {
    await openRoles()
    const defaults = await roles()
    assert.deepEqual(
      defaults.map((role) => role.name),
      ['worker', 'reviewer', 'side', 'compare'],
    )
    await shot('role-presets')
    for (const role of defaults) {
      const card = page.getByTestId('role-card-' + role.name)
      await card.click()
      await page.getByTestId('role-delete-btn').click()
      await page.getByRole('alertdialog').getByRole('button', { name: 'Delete', exact: true }).click()
      await card.waitFor({ state: 'detached' })
    }
    assert.deepEqual(await roles(), [])
    await returnToChat()
    const box = composer()
    const agents = async () => (await t.request('fetch_agents_request', { page: { limit: 50 } })).entries
    const before = (await agents()).length
    await box.fill('/btw this shortcut is unassigned')
    await box.press('Enter')
    await page
      .getByText(/No role is assigned to \/btw/)
      .first()
      .waitFor({ timeout: 5000 })
    assert.equal((await agents()).length, before)
    await box.fill('/delegate use the provider directly')
    await box.press('Enter')
    const dialog = page.getByTestId('delegate-dialog')
    await dialog.getByRole('button', { name: /Delegate to Codex/i }).waitFor({ timeout: 5000 })
    await dialog.getByRole('button', { name: 'Cancel' }).click()
    await dialog.waitFor({ state: 'hidden' })
    await openRoles()
    const restore = async (id) => {
      await page.getByTestId(id).click()
      await page.getByTestId('restore-default-roles-confirm-btn').click()
      await page.getByTestId('restore-default-roles-dialog').waitFor({ state: 'hidden' })
    }
    await restore('empty-restore-default-roles-btn')
    assert.deepEqual(await roles(), defaults)
    await page.getByTestId('role-card-compare').click()
    await page.locator('#role-shortcut').selectOption('review')
    await page.getByTestId('role-shortcut-transfer-hint').waitFor()
    await page.getByTestId('role-save-btn').click()
    await page.getByTestId('role-editor-dialog').waitFor({ state: 'hidden' })
    await restore('restore-default-roles-btn')
    assert.deepEqual(
      (await roles()).filter((r) => r.shortcut === 'review').map((r) => r.name),
      ['compare'],
    )
    await page.getByTestId('role-card-reviewer').click()
    await page.locator('#role-shortcut').selectOption('review')
    await page.getByTestId('role-save-btn').click()
    await page.getByTestId('role-editor-dialog').waitFor({ state: 'hidden' })
    await returnToChat()
  })

  await step('change automatic delegation limits and return to role settings', async () => {
    await page.keyboard.press('Meta+,')
    const nav = page.getByRole('navigation', { name: 'Settings' })
    await nav.getByRole('button', { name: 'Multi-agent', exact: true }).click()
    await page.getByRole('button', { name: 'Advanced', exact: true }).click()
    const limits = [
      ['Max delegation depth', 'maxDepth', 4, 7, '256'],
      ['Max workers per group', 'maxWorkersPerGroup', 4, 8, '0'],
      ['Consecutive failure limit', 'maxConsecutiveFailures', 3, 5, '2.5'],
    ]
    for (const [name, key, defaultValue, custom, invalid] of limits) {
      const field = page.getByRole('spinbutton', { name })
      await field.waitFor()
      assert.equal(await field.inputValue(), String(defaultValue))
      await field.fill(invalid)
      await field.press('Enter')
      assert.equal(await field.inputValue(), String(defaultValue))
      await field.fill(String(custom))
      await field.press('Enter')
      await page.locator('input[aria-label="' + name + '"][value="' + custom + '"]').waitFor({ timeout: 5000 })
      assert.equal((await t.request('get_daemon_config_request')).config.orchestration[key], custom)
    }
    await shot('advanced-delegation-limits')
    await page.getByRole('button', { name: 'Open Roles', exact: true }).click()
    await page.getByTestId('role-card-reviewer').waitFor()
  })

  await step('keep a read-only role read-only across provider changes and reopening', async () => {
    const card = page.getByTestId('role-card-compare')
    const dialog = page.getByTestId('role-editor-dialog')
    const account = dialog.locator('#role-provider')
    const mode = dialog.locator('#role-mode')
    await card.click()
    assert.equal(await account.inputValue(), 'codex')
    assert.equal(await mode.inputValue(), 'read-only')
    await account.selectOption('claude')
    assert.equal(await mode.inputValue(), 'plan')
    await dialog.getByTestId('role-save-btn').click()
    await dialog.waitFor({ state: 'hidden' })
    const saved = (await roles()).find((role) => role.name === 'compare')
    assert.equal(saved.provider, 'claude')
    assert.equal(saved.modeId, 'plan')
    await card.click()
    assert.equal(await mode.inputValue(), 'plan')
    await account.selectOption('codex')
    assert(['read-only', 'plan'].includes(await mode.inputValue()))
    await dialog.getByRole('button', { name: 'Cancel' }).click()
    await dialog.waitFor({ state: 'hidden' })
  })

  await step('create and edit a role with native model, thinking and permissions', async () => {
    await page.getByTestId('add-role-btn').click()
    const dialog = page.getByTestId('role-editor-dialog')
    const field = (id) => dialog.locator('#role-' + id)
    const save = async () => {
      await dialog.getByTestId('role-save-btn').click()
      await dialog.waitFor({ state: 'hidden' })
    }
    await field('name').fill('Codex')
    assert(await dialog.getByTestId('role-save-btn').isDisabled())
    await field('name').fill('auditor')
    await field('provider').selectOption('codex')
    await field('model').selectOption('thorough')
    await field('thinking').selectOption('high')
    await field('mode').selectOption('read-only')
    await field('model').selectOption('fast')
    assert(await field('thinking').isDisabled())
    assert.equal(await field('thinking').inputValue(), '')
    await field('model').selectOption('thorough')
    assert.equal(await field('thinking').inputValue(), 'medium')
    await field('thinking').selectOption('high')
    await field('workspace').selectOption('isolated')
    await field('context').selectOption('clean')
    assert.equal(await field('notify-parent').count(), 0)
    await field('description').fill('Review changes and report regressions')
    await save()
    const created = (await roles()).find((role) => role.name === 'auditor')
    await page.getByTestId('role-card-auditor').click()
    for (const [id, expected] of [
      ['provider', 'codex'],
      ['mode', 'read-only'],
      ['model', 'thorough'],
      ['thinking', 'high'],
      ['workspace', 'isolated'],
      ['context', 'clean'],
    ]) {
      assert.equal(await field(id).inputValue(), expected)
    }
    await field('instructions').fill('List findings by severity.')
    await shot('role-settings')
    await save()
    const edited = (await roles()).find((role) => role.id === created.id)
    assert.equal(edited.id, created.id)
    assert.equal('notifyParent' in edited, false)
    assert.equal(edited.context, 'clean')
    assert.equal(edited.workspace, 'isolated')
    assert.equal(edited.instructions, 'List findings by severity.')
    await returnToChat()
  })

  await step('a saved role routes through the main assistant and delegates with --to @auditor', async () => {
    const role = (await roles()).find((item) => item.name === 'auditor')
    const box = composer()
    await box.fill('@aud')
    const option = page.getByText('@auditor', { exact: true }).first()
    await option.waitFor({ timeout: 7000 })
    await shot('mention-saved-role')
    await option.click()
    if ((await box.textContent()).trim() !== '@auditor') throw new Error('Role was not inserted')
    await box.fill('@auditor Review this fix for stale cache entries')
    await box.press('Enter')
    await page.getByText('Delegated cache expiry audit to @auditor.').first().waitFor({ timeout: 30_000 })
    await page.getByText('I verified the Codex cache expiry finding.').nth(1).waitFor({ timeout: 30_000 })
    const { entries } = await t.request('fetch_agents_request', { page: { limit: 50 } })
    const roleWorkers = entries.filter((agent) => agent.agentRoleId === role.id)
    assert.equal(roleWorkers.length, 1)
    const [worker] = roleWorkers
    if (worker.provider !== role.provider || worker.currentModeId !== role.modeId) {
      throw new Error('Expected the saved Codex role and its read-only mode')
    }
    assert.equal(worker.lineage?.managedBy, 'agent')
    assert.equal(Boolean(worker.lineage?.userMention), false)
    assert.equal(worker.model, 'thorough')
    assert.equal(worker.thinkingOptionId, 'high')
    await openRoles()
    await page.getByTestId('role-card-auditor').click()
    await page.getByTestId('role-delete-btn').click()
    await page.getByRole('alertdialog').getByRole('button', { name: 'Delete', exact: true }).click()
    await page.getByTestId('role-card-auditor').waitFor({ state: 'detached' })
    assert.equal((await roles()).length, 4)
    await returnToChat()
  })

  await step('inline role mentions stay editable and send as normal message text', async () => {
    const saved = await roles()
    const box = composer()
    const agents = async () => (await t.request('fetch_agents_request', { page: { limit: 50 } })).entries
    const count = (await agents()).length
    const replies = page.getByText('Claude analyzed the repository')
    const previousReplies = await replies.count()
    const marks = box.locator('.role-mention')
    await box.fill('请 @rev')
    await page.getByRole('option').filter({ hasText: '@reviewer' }).click({ timeout: 7000 })
    await marks.waitFor({ timeout: 5000 })
    assert.equal(await box.textContent(), '请 @reviewer ')
    await box.press('Backspace')
    await box.press('Backspace')
    assert.equal(await box.textContent(), '请 @reviewe')
    assert.equal(await marks.count(), 0)
    const text = '请 @reviewer @前端开发，检查 contact@reviewer.dev 和 @missing。'
    await box.fill(text)
    assert.deepEqual(await marks.allTextContents(), ['@reviewer'])
    await bindRoles(saved.map((r) => (r.name === 'compare' ? { ...r, name: '前端开发' } : r)))
    await marks.nth(1).waitFor({ timeout: 5000 })
    assert.deepEqual(await marks.allTextContents(), ['@reviewer', '@前端开发'])
    assert.equal(await box.textContent(), text)
    await shot('inline-role-mentions')
    await box.press('Enter')
    const bubble = page.getByTestId('user-message').last().locator('.user-bubble')
    const sent = bubble.locator('.role-mention')
    await sent.nth(1).waitFor({ timeout: 7000 })
    assert.deepEqual(await sent.allTextContents(), ['@reviewer', '@前端开发'])
    assert.equal(await bubble.textContent(), text)
    await replies.nth(previousReplies).waitFor({ timeout: 15_000 })
    assert.equal((await agents()).length, count)
    await bindRoles(saved)
  })

  await step('/btw side chat in right workspace + quote to main', async () => {
    const box = composer()
    await box.fill('/btw What is in README.md?')
    await box.press('Enter')
    const panel = page.getByTestId('workers-panel')
    await panel.waitFor({ timeout: 20_000 })
    await panel.getByText('README.md contains the heading # A.').first().waitFor({ timeout: 30_000 })
    await page.getByText('I verified the Codex cache expiry finding.').first().waitFor({ timeout: 10_000 })
    const followUp = panel.getByTestId('worker-composer')
    const input = followUp.getByRole('textbox')
    const tall = async () => (await followUp.boundingBox()).height
    if ((await tall()) > 50) throw new Error(`Empty follow-up box is ${await tall()}px tall`)
    await shot('side-chat-worker-view')
    await input.fill('one\ntwo\nthree')
    if ((await tall()) < 70) throw new Error(`Follow-up box did not grow: ${await tall()}px`)
    await shot('side-chat-follow-up')
    await input.fill('')
    await panel.getByRole('button', { name: 'Quote to main' }).click()
    await page.getByTestId('composer-quote-row').first().waitFor({ timeout: 5_000 })
  })

  await step(
    'live delegated reviewer shows in command dock crown + Summary and wakes parent automatically',
    async () => {
      const box = composer()
      await box.fill('DELEGATE_LIVE_REVIEW')
      await box.press('Enter')
      const batchCard = page.getByTestId('subagent-batch-card')
      await batchCard.waitFor({ timeout: 20_000 })
      await page.waitForFunction(
        () => document.querySelector('[data-testid="subagent-batch-card"]')?.hasAttribute('data-waiting') === true,
        undefined,
        { timeout: 10_000 },
      )
      await batchCard.getByText('Codex Review').first().waitFor({ timeout: 10_000 })
      const trigger = page.getByTestId('session-inspector-trigger')
      await trigger.click()
      const inspector = page.getByTestId('session-inspector')
      await inspector.waitFor({ timeout: 10_000 })
      await inspector.getByTestId('inspector-waiting-workers').waitFor({ timeout: 10_000 })
      await shot('live-worker-in-main-and-summary')
      await trigger.click()
      await inspector.waitFor({ state: 'hidden', timeout: 5_000 })
      await page.getByText('Received reviewer callback automatically').first().waitFor({ timeout: 30_000 })
      await page.waitForFunction(
        () => !document.querySelector('[data-testid="subagent-batch-card"]')?.hasAttribute('data-waiting'),
        undefined,
        { timeout: 10_000 },
      )
    },
  )

  await step('cross-provider cohort delegation + settled citation + agent worker apply + side-pane view', async () => {
    const box = composer()
    await box.fill('DELEGATE_COHORT')
    await box.press('Enter')
    await page.getByText('Synthesized both Codex workers cleanly.').first().waitFor({ timeout: 45_000 })
    if (!existsSync(join(t.project, 'worker1.txt'))) {
      throw new Error('worker1.txt was not applied to main project directory by agent')
    }
    const content = readFileSync(join(t.project, 'worker1.txt'), 'utf8')
    if (content.trim() !== 'from-worker-1') throw new Error(`unexpected worker1.txt content: ${content}`)
    const runRow = page.getByTestId('orchestration-run-row').last()
    await runRow.waitFor({ timeout: 15_000 })
    await runRow.locator('button').first().click()
    await shot('delegation-folded-run')
    await runRow.getByRole('button', { name: /w1/ }).first().click()
    const panel = page.getByTestId('workers-panel')
    await panel.getByText('Implemented worker1.txt in isolated worktree.').first().waitFor({ timeout: 20_000 })
    await panel.getByTestId('worker-status-bar').waitFor({ timeout: 10_000 })
    if ((await panel.getByRole('button', { name: 'Apply changes' }).count()) > 0) {
      throw new Error('settled agent-managed worker should not show ghost Apply changes button')
    }
    await shot('worker-view-settled-agent')
  })

  await step('user-initiated /delegate worktree + UI Apply changes + pending user worktree', async () => {
    const box = composer()
    await box.fill('/delegate Edit user-worker-1')
    await box.press('Enter')
    const dlg = page.getByTestId('delegate-dialog')
    await dlg.waitFor({ timeout: 10_000 })
    const notifyTrue = dlg.getByTestId('delegate-notify-true')
    const notifyFalse = dlg.getByTestId('delegate-notify-false')
    await notifyTrue.waitFor({ state: 'visible', timeout: 5_000 })
    assert.equal(await dlg.getByTestId('delegate-options-panel').count(), 0)
    assert.equal(await notifyTrue.getAttribute('aria-pressed'), 'true')
    assert.equal(await notifyFalse.getAttribute('aria-pressed'), 'false')
    const summaryText = (await dlg.getByTestId('delegate-options-toggle').textContent()) ?? ''
    assert(!/Return to main|Sub-agent only|Return result to main|Pause for my review/.test(summaryText))
    await notifyFalse.click()
    assert.equal(await notifyTrue.getAttribute('aria-pressed'), 'false')
    assert.equal(await notifyFalse.getAttribute('aria-pressed'), 'true')
    const savedRoles = await roles()
    const codexRole = savedRoles.find((role) => role.provider === 'codex') ?? savedRoles[0]
    const otherRole = savedRoles.find((role) => role.id !== codexRole?.id)
    const roleSelect = dlg.locator('#delegate-role')
    for (const role of [otherRole, codexRole].filter(Boolean)) {
      await roleSelect.selectOption(role.id)
      assert.equal(await notifyFalse.getAttribute('aria-pressed'), 'true')
      assert.equal(await notifyTrue.isDisabled(), false)
      assert.equal(await notifyFalse.isDisabled(), false)
    }
    await roleSelect.selectOption('')
    assert.equal(await notifyFalse.getAttribute('aria-pressed'), 'true')
    await notifyTrue.click()
    assert.equal(await notifyTrue.getAttribute('aria-pressed'), 'true')
    assert.equal(await notifyFalse.getAttribute('aria-pressed'), 'false')
    await shot('delegate-dialog')
    await dlg.getByTestId('delegate-submit-btn').click()
    await dlg.waitFor({ state: 'hidden', timeout: 10_000 })
    const panel = page.getByTestId('workers-panel')
    await panel.getByText('Implemented user-worker1.txt in isolated worktree.').first().waitFor({ timeout: 30_000 })
    await shot('worker-view-worktree')
    await panel.getByRole('button', { name: 'Apply changes' }).click()
    await page.waitForTimeout(800)
    if (!existsSync(join(t.project, 'user-worker1.txt'))) {
      throw new Error('user-worker1.txt was not applied to main project directory')
    }
    const content = readFileSync(join(t.project, 'user-worker1.txt'), 'utf8')
    if (content.trim() !== 'from-user-worker-1') throw new Error(`unexpected user-worker1.txt content: ${content}`)

    await box.fill('/delegate Edit user-worker-2')
    await box.press('Enter')
    await dlg.waitFor({ timeout: 10_000 })
    await dlg.getByTestId('delegate-submit-btn').click()
    await dlg.waitFor({ state: 'hidden', timeout: 10_000 })
    await panel.getByText('Implemented user-worker2.txt in isolated worktree.').first().waitFor({ timeout: 30_000 })
    await page.getByText('Noted user-delegated worker 2 completion.').first().waitFor({ timeout: 30_000 })
  })

  await step('Review changes starts the role bound to review', async () => {
    await page.getByRole('button', { name: 'Open a panel' }).click()
    await page.getByRole('menuitem', { name: /Changes/i }).click()
    const changes = page.locator('[data-panel-page="changes"]')
    const saved = await roles()
    await bindRoles(saved.map((r) => (r.shortcut === 'review' ? { ...r, name: 'checkAndEdit', modeId: 'auto' } : r)))
    const writable = changes.getByRole('button', { name: /Review changes · @checkAndEdit/ })
    await writable.waitFor({ timeout: 5000 })
    assert.match(await writable.getAttribute('title'), /shared workspace, can edit files/)
    await bindRoles(saved)
    await changes.getByRole('button', { name: 'Review changes', exact: true }).click()
    const panel = page.getByTestId('workers-panel')
    const reviewRole = (await roles()).find((role) => role.shortcut === 'review')
    assert.equal(reviewRole.provider, 'codex')
    await panel.getByText('Codex Review: worker1.txt looks good').first().waitFor({ timeout: 30_000 })
    const { entries } = await t.request('fetch_agents_request', { page: { limit: 50 } })
    assert(
      entries.some((agent) => agent.agentRoleId === reviewRole.id && agent.lineage?.isolation === 'shared-readonly'),
    )
    await panel.getByRole('button', { name: 'Send to fix' }).waitFor()
    if (await panel.getByRole('button', { name: /Forward|Retry with another model/ }).count()) {
      throw new Error('Unexpected worker forwarding action')
    }
  })

  await step('explicit /review-with still supports cross-model review', async () => {
    const box = composer()
    await box.fill('/review-with Check edge cases')
    await box.press('Enter')
    const dialog = page.getByRole('dialog', { name: 'Review changes with…' })
    if ((await dialog.getByRole('textbox').inputValue()) !== 'Check edge cases') throw new Error('Lost review focus')
    await shot('review-with-menu')
    await dialog.getByRole('button', { name: /Codex/i }).click()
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
    await page.locator('[data-testid="provider-stack"][data-count="2"]').first().waitFor({ timeout: 10_000 })
    await shot('timeline-after-handoff')
  })

  await step(
    'top-right floating SessionInspector (overlay & pinned adaptive modes) + sidebar tree toggle',
    async () => {
      const trigger = page.getByTestId('session-inspector-trigger')
      const inspector = page.getByTestId('session-inspector')

      await trigger.click()
      await inspector.waitFor({ timeout: 10_000 })
      if ((await inspector.getAttribute('data-summary-mode')) !== 'overlay') {
        throw new Error('expected overlay mode while right Explorer makes conversation pane narrow')
      }
      await inspector.getByTestId('inspector-workers').waitFor({ timeout: 10_000 })
      if (await inspector.getByRole('button', { name: /Handoff to another model|Delegate subtask/ }).count()) {
        throw new Error('Unexpected manual summary actions')
      }
      await page.keyboard.press('Escape')
      await inspector.waitFor({ state: 'visible', timeout: 3_000 })
      await composer().click()
      await inspector.waitFor({ state: 'hidden', timeout: 5_000 })

      await page.getByRole('button', { name: 'Toggle explorer' }).click()
      await trigger.click()
      await page.locator('[data-testid="session-inspector"][data-summary-mode="pinned"]').waitFor({
        state: 'visible',
        timeout: 10_000,
      })
      await shot('session-inspector-card')
      await page.keyboard.press('Escape')
      await inspector.waitFor({ state: 'visible', timeout: 3_000 })

      await page.getByRole('button', { name: 'Organize sidebar' }).click()
      await page.getByRole('menuitem', { name: 'Subtasks' }).hover()
      await page.getByRole('menuitem', { name: 'Sidebar tree' }).click()
      await page.getByTestId('sidebar-worker-tree').first().waitFor({ timeout: 10_000 })
      await inspector.waitFor({ state: 'visible', timeout: 3_000 })
      await shot('sidebar-tree-mode')

      const tree = page.getByTestId('sidebar-worker-tree').first()
      const parentRow = page
        .locator('[data-testid="conversation-row"], [data-testid="workspace-row"]')
        .filter({ has: page.getByTestId('sidebar-tree-toggle') })
        .first()
      const parentTitle = parentRow.locator('button.text-left')
      const treeToggle = parentRow.getByTestId('sidebar-tree-toggle')
      await parentTitle.click()
      await page.waitForTimeout(300)
      if (!(await tree.isVisible())) throw new Error('clicking the selected parent title folded its subtask tree')
      await treeToggle.click()
      await tree.waitFor({ state: 'hidden', timeout: 5_000 })
      await parentTitle.click()
      await page.waitForTimeout(300)
      if (await tree.isVisible()) throw new Error('clicking the parent title unfolded a tree folded by hand')
      await treeToggle.click()
      await tree.waitFor({ timeout: 5_000 })
      await inspector.waitFor({ state: 'visible', timeout: 3_000 })

      await page.getByRole('button', { name: 'Toggle explorer' }).click()
      await inspector.waitFor({ state: 'hidden', timeout: 5_000 })
      await page.getByRole('button', { name: 'Toggle explorer' }).click()
      await inspector.waitFor({ state: 'visible', timeout: 5_000 })

      await trigger.click()
      await inspector.waitFor({ state: 'hidden', timeout: 5_000 })
    },
  )

  await step(
    'Needs you (Decisions) global inbox page + unapplied agent worker remains manually applyable',
    async () => {
      await page
        .getByRole('button', { name: /Needs you/i })
        .first()
        .click()
      const decisionsPage = page.getByTestId('decisions-page')
      await decisionsPage.waitFor({ timeout: 10_000 })
      await decisionsPage
        .getByText(/Edit user-worker-2/i)
        .first()
        .waitFor({ timeout: 10_000 })
      if ((await decisionsPage.getByText(/^w2$/).count()) > 0) {
        throw new Error('agent-managed worker w2 should not appear in Needs you')
      }
      await shot('needs-you-page')

      await page.getByText('Design the cache layer').first().click()
      await page.getByTestId('sidebar-worker-tree').getByText('w2', { exact: true }).first().click()
      const panel = page.getByTestId('workers-panel')
      await panel.getByText('Implemented worker2.txt in isolated worktree.').first().waitFor({ timeout: 20_000 })
      const applyBtn = panel.getByRole('button', { name: 'Apply changes' })
      await applyBtn.waitFor({ timeout: 10_000 })
      await shot('unapplied-agent-worker-actionable')
      await applyBtn.click()
      await page.waitForTimeout(800)
      if (!existsSync(join(t.project, 'worker2.txt'))) {
        throw new Error('worker2.txt was not applied when clicking Apply changes on unapplied agent worker w2')
      }
      const content2 = readFileSync(join(t.project, 'worker2.txt'), 'utf8')
      if (content2.trim() !== 'from-worker-2') throw new Error(`unexpected worker2.txt content: ${content2}`)
    },
  )

  if (t.errors.length) {
    throw new Error(`Console/page errors detected:\n${t.errors.join('\n')}`)
  }
  console.log('orchestration e2e: ALL PASSED')
} finally {
  await t.close()
  rmSync(mockBin, { recursive: true, force: true })
}
