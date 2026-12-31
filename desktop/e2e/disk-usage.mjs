import assert from 'node:assert/strict'
import { statfsSync } from 'node:fs'
import { startConversation } from './timeline-seed.mjs'
import { launch } from './harness.mjs'

const zh = process.env.ARIES_LANG === 'zh'
const t = await launch({ providers: { claude: { command: ['/usr/bin/true'] } }, env: { ARIES_LANG: zh ? 'zh' : 'en' } })
const { page } = t
page.setDefaultTimeout(8000)
try {
  const disk = page.getByRole('img', { name: zh ? /磁盘用量/ : /Disk usage/ })
  const toggle = page.getByRole('switch', { name: zh ? '磁盘用量' : 'Disk usage' })
  const settings = async () => {
    await page.keyboard.press('Meta+,')
    const nav = page.getByRole('navigation', { name: zh ? '设置' : 'Settings' })
    await nav.getByRole('button', { name: zh ? '外观' : 'Appearance' }).click()
    await toggle.waitFor()
  }
  await t.request('project.add.request', { cwd: t.project })
  await page.getByTestId('composer-controls').waitFor()
  assert.equal(await disk.count(), 0)
  await settings()
  assert.equal(await toggle.isChecked(), false)
  await toggle.click()
  assert.equal(await toggle.isChecked(), true)
  await t.shot('disk-settings')
  await page.reload()
  await disk.waitFor()
  const { totalBytes, availableBytes } = await t.request('usage.disk.request')
  const stats = statfsSync(t.serviceHome)
  assert.equal(totalBytes, stats.blocks * stats.bsize)
  assert.ok(Math.abs(availableBytes - stats.bavail * stats.bsize) < 1024 ** 3)
  assert.equal(await disk.innerText(), '')
  await disk.locator('svg').waitFor()
  const fill = await disk.locator('[style*="width"]').evaluate((element) => element.style.width)
  assert.match(fill, /^\d+%$/)
  await t.shot('disk-composer')
  await disk.hover()
  await page.getByRole('tooltip').waitFor()
  const details = await page.getByRole('tooltip').innerText()
  assert.ok(details.includes(fill))
  assert.match(details, zh ? /剩余空间/ : /Free space/)
  await t.shot('disk-hover')
  await page.keyboard.press('Escape')
  await page.getByRole('tooltip').waitFor({ state: 'hidden' })
  await page.setViewportSize({ width: 780, height: 720 })
  await page.waitForFunction(() => window.innerWidth === 780)
  await page.waitForFunction(() => {
    const where = document.querySelector('[data-testid="new-workspace-where"]').getBoundingClientRect()
    const meter = document.querySelector('.disk-usage').getBoundingClientRect()
    return where.bottom <= meter.top && meter.width > 0
  })
  await t.shot('disk-narrow')
  await page.setViewportSize({ width: 1280, height: 820 })
  await page.waitForFunction(() => window.innerWidth === 1280)
  await startConversation(t.request, t.project, 'Disk display test')
  await page.getByTestId('sidebar').getByText('Disk display test', { exact: true }).first().click()
  await page.getByTestId('timeline').waitFor()
  await disk.waitFor()
  await t.shot('disk-conversation')
  await settings()
  assert.equal(await toggle.isChecked(), true)
  await toggle.click()
  await page.reload()
  await page.getByTestId('composer-controls').waitFor()
  assert.equal(await disk.count(), 0)
  assert.deepEqual(t.errors, [])
} catch (error) {
  await t.shot('disk-error')
  throw error
} finally {
  await t.close()
}
