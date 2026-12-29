import { beforeEach, describe, expect, it, vi } from 'vitest'
import { generateKey } from '@aries/bridge/channel'
import { formatPairingLink } from '@aries/bridge/links'

type MockClient = {
  request: ReturnType<typeof vi.fn>
  ask: ReturnType<typeof vi.fn>
}

let activeSession: { client: MockClient } | null = null
let activeHost: { id: string; name: string; url: string } | null = null

vi.mock('@/lib/app', () => ({
  session: () => activeSession,
}))
vi.mock('@/lib/hosts', () => ({
  currentHost: () => activeHost,
}))

const { hostUsage, UsageUnavailable } = await import('./api')

const sampleReportJson = {
  today: {
    totals: { t: [10, 5, 2, 1], c: 0.1, u: 0, r: 1 },
    models: [],
    days: [{ t: [10, 5, 2, 1], c: 0.1, u: 0, r: 1 }],
  },
  week: { totals: { t: [10, 5, 2, 1], c: 0.1, u: 0, r: 1 }, models: [], days: [] },
  month: { totals: { t: [10, 5, 2, 1], c: 0.1, u: 0, r: 1 }, models: [], days: [] },
  lastDay: 20_767,
  files: 3,
}

const [, pubKey] = generateKey()
const pairedUrl = formatPairingLink({ addrs: '192.168.1.2:61034', key: pubKey, token: 'tok-1' }, null, 'Studio')

beforeEach(() => {
  activeSession = null
  activeHost = null
})

describe('hostUsage', () => {
  it('throws UsageUnavailable when not connected', async () => {
    await expect(hostUsage()).rejects.toBeInstanceOf(UsageUnavailable)
  })

  it('uses usage.local.request directly when supported', async () => {
    const request = vi.fn().mockResolvedValue({ report: sampleReportJson })
    const ask = vi.fn()
    activeSession = { client: { request, ask } }
    activeHost = { id: 'h1', name: 'Direct', url: 'ws://127.0.0.1:4242/ws' }

    const report = await hostUsage()
    expect(request).toHaveBeenCalledWith('usage.local.request', {}, 60_000)
    expect(ask).not.toHaveBeenCalled()
    expect(report?.files).toBe(3)
    expect(report?.today.totals.tokens.input).toBe(10)
  })

  it('falls back to legacy aries_usage_request on paired hosts when RPC is unsupported', async () => {
    const request = vi.fn().mockRejectedValue(new Error('Unsupported service request: usage.local.request'))
    const ask = vi.fn().mockResolvedValue({ type: 'aries_usage', report: sampleReportJson })
    activeSession = { client: { request, ask } }
    activeHost = { id: 'h2', name: 'Old Mac', url: pairedUrl }

    const report = await hostUsage()
    expect(request).toHaveBeenCalledWith('usage.local.request', {}, 60_000)
    expect(ask).toHaveBeenCalledWith({ type: 'aries_usage_request' }, 'aries_usage', expect.any(Function), 60_000)
    expect(report?.lastDay).toBe(20_767)
  })

  it('throws UsageUnavailable on non-paired host when RPC is unsupported', async () => {
    const request = vi.fn().mockRejectedValue(new Error('Unsupported service request: usage.local.request'))
    const ask = vi.fn()
    activeSession = { client: { request, ask } }
    activeHost = { id: 'h3', name: 'Standalone', url: 'ws://10.0.0.5:4242/ws' }

    await expect(hostUsage()).rejects.toBeInstanceOf(UsageUnavailable)
    expect(ask).not.toHaveBeenCalled()
  })

  it('rethrows non-unsupported errors without falling back', async () => {
    const request = vi.fn().mockRejectedValue(new Error('The connection to the service closed'))
    const ask = vi.fn()
    activeSession = { client: { request, ask } }
    activeHost = { id: 'h4', name: 'Mac', url: pairedUrl }

    await expect(hostUsage()).rejects.toThrow('The connection to the service closed')
    expect(ask).not.toHaveBeenCalled()
  })
})
