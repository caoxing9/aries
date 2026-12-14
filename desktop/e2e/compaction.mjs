import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { setTimeout as sleep } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'

const live = process.argv.includes('--live')
const error = '摘要生成超时，原有上下文仍然保留。'
const windowSize = 200000

async function mockProvider(provider) {
  if (process.argv.includes('--version')) {
    console.log(provider === 'agy' ? '1.5.21' : '2.1.0')
    return
  }
  const send = (message) => console.log(JSON.stringify(message))
  const sessionId = `demo-${provider}`
  const system = (subtype, fields) => send({ type: 'system', subtype, ...fields })
  const notify = (method, params) => send({ jsonrpc: '2.0', method, params })
  const update = (sessionUpdate, fields) =>
    notify('session/update', { sessionId, update: { sessionUpdate, ...fields } })
  const command = provider === 'gemini' ? 'compress' : 'compact'
  const description = '压缩当前对话，释放上下文空间'
  const pause = () => sleep(process.env.ARIES_MOCK_LIVE ? 2400 : 450)
  let count = 0
  let used = 172000
  let enabled = false
  if (provider === 'claude') system('init', { session_id: sessionId })
  for await (const line of createInterface({ input: process.stdin })) {
    const { type, message, method, params, request_id, id } = JSON.parse(line)
    const reply = (result) => send({ jsonrpc: '2.0', id, result })
    if (type === 'control_request') {
      const response = { commands: [{ name: command, description, builtin: true }] }
      send({ type: 'control_response', response: { subtype: 'success', request_id, response } })
    } else if (type === 'user') {
      const text = message.content
      const manual = text.startsWith('/compact')
      const fail = text.includes('失败') || text.includes('重试策略')
      system('status', { status: 'compacting' })
      await pause()
      if (fail) {
        system('status', { status: null, compact_result: 'failed', compact_error: error })
      } else {
        const after = manual ? Math.max(1000, Math.floor(used * 0.4)) : 46000
        if (!manual) used = 172000
        system('compact_boundary', {
          compact_metadata: { trigger: manual ? 'manual' : 'auto', pre_tokens: used, post_tokens: after },
        })
        used = after
      }
      if (!manual) {
        const answer = fail
          ? '重试只针对网络超时，最多两次。已提交的请求会复用原有的幂等键。'
          : '排查了请求链路。首屏的三个接口在串行等待，改为并行加载后，首屏耗时从 **1.8 秒** 降到了 **740 毫秒**。'
        send({
          type: 'assistant',
          message: { model: 'mock', content: [{ type: 'text', text: answer }], usage: { input_tokens: used } },
        })
      }
      send({ type: 'result', is_error: false, modelUsage: { mock: { contextWindow: windowSize } } })
    } else if (method === 'initialize') {
      enabled = !!params.clientCapabilities?.session?.compaction
      reply({
        protocolVersion: 1,
        agentInfo: { name: provider, version: '1.5.21' },
        agentCapabilities: { loadSession: true },
      })
    } else if (method === 'thread/start' || method === 'thread/resume') {
      reply({ thread: { id: sessionId, name: 'Codex · 手动压缩' } })
    } else if (method === 'skills/list') {
      reply({ data: [] })
    } else if (method === 'turn/start' || method === 'thread/compact/start') {
      const turn = { id: `turn-${++count}` }
      const usage = () =>
        notify('thread/tokenUsage/updated', {
          tokenUsage: { last: { totalTokens: used }, modelContextWindow: windowSize },
        })
      reply(method === 'turn/start' ? { turn } : {})
      notify('turn/started', { turn })
      usage()
      if (count > 1 || method === 'thread/compact/start') {
        const item = { type: 'contextCompaction', id: `compact-${count}` }
        notify('item/started', { item })
        await pause()
        notify('item/completed', { item })
        used = Math.floor(used / 4)
        usage()
      } else {
        notify('item/completed', { item: { type: 'agentMessage', text: '检查完了。已记录慢查询和对应的索引建议。' } })
      }
      notify('turn/completed', { turn: { ...turn, status: 'completed' } })
    } else if (method === 'session/new' || method === 'session/load') {
      update('available_commands_update', {
        availableCommands: provider === 'grok' ? [] : [{ name: command, description }],
      })
      reply({ sessionId, modes: { currentModeId: 'default', availableModes: [{ id: 'default', name: 'Default' }] } })
    } else if (method === 'session/prompt') {
      update('usage_update', { used, size: windowSize })
      if (enabled) {
        const compactionId = `compact-${++count}`
        update('compaction_update', { status: 'in_progress', compactionId })
        update('compaction_summary_chunk', { compactionId, content: { type: 'text', text: '保留关键决策' } })
        await pause()
        if (provider === 'grok') {
          update('compaction_update', { status: 'failed', compactionId, error })
        } else {
          used = Math.floor(used / 3)
          update('usage_update', { used, size: windowSize })
          update('compaction_update', { status: 'completed', compactionId })
        }
      }
      update('agent_message_chunk', {
        content: { type: 'text', text: '保留了索引方案和验证结果，接下来可以继续优化查询。' },
      })
      reply({ stopReason: 'end_turn' })
    } else if (id !== undefined) {
      reply({})
    }
  }
}

async function preview() {
  const { launch } = await import('./harness.mjs')
  const { settle } = await import('./timeline-seed.mjs')
  const bin = mkdtempSync(join(tmpdir(), 'aries-compact-bin-'))
  const service = fileURLToPath(new URL('../../target/debug/aries-service', import.meta.url))
  const install = (name, script) => writeFileSync(join(bin, name), `#!/bin/sh\n${script}\n`, { mode: 0o700 })
  install('aries-service', `export PATH="${bin}:$PATH"\nexec "${service}" "$@"`)
  for (const name of ['claude', 'codex', 'gemini', 'agy', 'grok']) {
    install(name, `exec "${process.execPath}" "${fileURLToPath(import.meta.url)}" --mock ${name} "$@"`)
  }
  const demo = await launch({
    serviceBin: join(bin, 'aries-service'),
    env: { ARIES_LANG: 'zh', ARIES_MOCK_LIVE: live ? '1' : '', CODEX_HOME: join(bin, 'codex-home') },
    files: { '.aries/providers/antigravity/default/antigravity-acp/antigravity-oauth-token': '{}' },
  })
  const { app, page, request, project, shot } = demo
  const close = async () => {
    await demo.close()
    rmSync(bin, { recursive: true, force: true })
  }
  const create = async (provider, name, initialPrompt) => {
    const { agent } = await request('workspace.create.request', {
      source: { kind: 'directory', path: project },
      agent: { config: { provider }, initialPrompt, clientMessageId: crypto.randomUUID() },
    })
    await request('update_agent_request', { agentId: agent.id, name })
    return agent.id
  }
  const send = (agentId, text) =>
    request('send_agent_message_request', { agentId, text, messageId: crypto.randomUUID() })
  const verify = async (agentId, expected) => {
    await settle(request, agentId, { timeout: 15000 })
    const { entries } = await request('fetch_agent_timeline_request', { agentId })
    const rows = entries.map((entry) => entry.item).filter((item) => item.type === 'compaction')
    assert.deepEqual(
      rows.map((row) => [row.status, row.trigger]),
      expected,
      JSON.stringify(entries),
    )
    for (const row of rows.filter((row) => row.status === 'completed')) {
      assert.equal(row.windowTokens, windowSize)
      assert.ok(row.beforeTokens > row.afterTokens)
    }
  }
  try {
    await page.evaluate(() => {
      const saved = JSON.parse(localStorage.getItem('aries.settings') ?? '{}')
      localStorage.setItem('aries.settings', JSON.stringify({ ...saved, vibrancy: false }))
    })
    await page.reload()
    await page.locator('[data-conn="open"]').first().waitFor({ timeout: 15000 })
    await request('project.add.request', { cwd: project })
    const scenarios = [
      ['grok', 'Grok · 压缩失败', '检查现有索引是否足够'],
      ['antigravity', 'Antigravity · 自动压缩', '整理现有的查询优化方案'],
      ['gemini', 'Gemini · 手动压缩', '/compress'],
      ['codex', 'Codex · 手动压缩', '分析最近的慢查询'],
    ]
    await Promise.all(
      scenarios.map(async ([provider, name, prompt]) => {
        const agentId = await create(provider, name, prompt)
        if (provider === 'codex') {
          await settle(request, agentId)
          await send(agentId, '/compact')
        }
        const manual = provider === 'gemini' || provider === 'codex'
        await verify(agentId, [[provider === 'grok' ? 'failed' : 'completed', manual ? 'manual' : 'auto']])
        const { commands } = await request('list_commands_request', { agentId })
        assert.equal(
          commands.some((entry) => ['compact', 'compress'].includes(entry.name)),
          provider !== 'grok',
        )
      }),
    )
    const title = '上下文压缩 · 本地预览'
    const agentId = await create('claude', title, '帮我排查首屏加载慢的原因')
    await page.getByTestId('sidebar').getByText(title, { exact: true }).first().click({ timeout: 10000 })
    if (await page.getByTestId('explorer').isVisible()) {
      await page.getByRole('button', { name: '切换资源面板' }).first().click()
    }
    const rows = page.getByTestId('compaction')
    await verify(agentId, [['completed', 'auto']])
    await rows.first().getByText('86% → 23%').waitFor({ timeout: 5000 })
    const composer = page.getByRole('textbox', { name: '消息', exact: true })
    await composer.click()
    await page.keyboard.type('/comp')
    await page.getByTestId('suggest').getByText('/compact', { exact: true }).click({ timeout: 5000 })
    await composer.press('Enter')
    await rows.nth(1).getByText('正在压缩上下文…').waitFor({ timeout: 5000 })
    await shot('compaction-loading')
    await settle(request, agentId)
    await send(agentId, '再看一下重试策略')
    await verify(agentId, [
      ['completed', 'auto'],
      ['completed', 'manual'],
      ['failed', 'auto'],
    ])
    await rows.nth(2).getByText('上下文压缩失败').waitFor({ timeout: 5000 })
    const legacy = await request('fetch_agent_timeline_request', { agentId }, {})
    const legacyItems = legacy.entries.map((entry) => entry.item)
    assert.equal(legacyItems.filter((item) => item.type === 'compaction').length, 2)
    assert.ok(legacyItems.some((item) => item.type === 'notification' && item.message === 'Context compaction failed'))
    await rows.first().getByRole('button').click()
    await rows.first().getByText('172,000 → 46,000 个 Token').waitFor({ timeout: 5000 })
    await rows.nth(2).getByRole('button').click()
    await rows.nth(2).getByText(error).waitFor({ timeout: 5000 })
    await page.mouse.move(5, 5)
    await shot('compaction-preview')
    assert.equal(await rows.count(), 3)
    assert.deepEqual(demo.errors, [])
    console.log('Verified all five simulated providers and desktop compaction rows.')
    if (live) {
      await page.emulateMedia({ reducedMotion: 'no-preference' })
      await app.evaluate(({ BrowserWindow, app }) => {
        const window = BrowserWindow.getAllWindows()[0]
        window.setOpacity(1)
        window.setIgnoreMouseEvents(false)
        window.center()
        window.show()
        window.focus()
        app.focus({ steal: true })
      })
      console.log('Interactive demo ready', demo.home)
      await new Promise((resolve) => {
        app.once('close', resolve)
        page.once('close', resolve)
        process.once('SIGINT', resolve)
        process.once('SIGTERM', resolve)
      })
    }
  } catch (failure) {
    await shot('compaction-debug').catch(() => {})
    throw failure
  } finally {
    await close()
  }
}

if (process.argv[2] === '--mock') await mockProvider(process.argv[3])
else await preview()
