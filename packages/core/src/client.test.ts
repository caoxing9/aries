import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { type ConnState, type Link, type Opened, ServiceClient } from './client'

/** A link the test drives: it answers the hello with `server_info`, and echoes requests back answered. */
function fakeLink(refuse = false): Link & { drop(): void } {
  let listener: (frame: string | Uint8Array) => void = () => {}
  let end: () => void = () => {}
  const closed = new Promise<void>((resolve) => (end = resolve))
  const say = (message: unknown) =>
    void Promise.resolve().then(() => listener(JSON.stringify({ type: 'session', message })))
  return {
    send(frame) {
      const parsed = JSON.parse(frame as string) as { type: string; message?: { type: string; requestId: string } }
      if (parsed.type === 'hello' && refuse)
        void Promise.resolve().then(() => listener(JSON.stringify({ type: 'hello.rejected', reason: 'too old' })))
      else if (parsed.type === 'hello') say({ type: 'status', payload: { status: 'server_info', hostname: 'mac' } })
      else if (parsed.type === 'session' && parsed.message)
        say({ type: `${parsed.message.type}_response`, payload: { requestId: parsed.message.requestId, ok: true } })
    },
    onFrame: (l) => (listener = l),
    close: () => end(),
    drop: () => end(),
    closed,
  }
}

const opened = (link: Link): Opened => ({ link, hello: { type: 'hello' }, url: 'x' })

describe('ServiceClient', () => {
  beforeEach(() => vi.useFakeTimers())
  afterEach(() => vi.useRealTimers())

  it('knows the round trip from its pings: at once when open, the median of the last few, gone with the link', async () => {
    let listener: (frame: string | Uint8Array) => void = () => {}
    let end: () => void = () => {}
    const delays = [40, 400, 50, 60, 2000, 45]
    const link: Link = {
      send(frame) {
        const type = (JSON.parse(frame as string) as { type: string }).type
        if (type === 'hello')
          void Promise.resolve().then(() =>
            listener(
              JSON.stringify({ type: 'session', message: { type: 'status', payload: { status: 'server_info' } } }),
            ),
          )
        if (type === 'ping') setTimeout(() => listener(JSON.stringify({ type: 'pong' })), delays.shift() ?? 50)
      },
      onFrame: (l) => (listener = l),
      close: () => end(),
      closed: new Promise<void>((resolve) => (end = resolve)),
    }
    let first = true
    const client = new ServiceClient(
      async () => {
        if (!first) throw new Error('gone')
        first = false
        return opened(link)
      },
      { pingMs: 10_000, deadMs: 60_000 },
    )
    const seen: (number | undefined)[] = []
    client.onLatency((ms) => seen.push(ms))
    client.start()
    await vi.advanceTimersByTimeAsync(40)
    expect(client.latency).toBe(40)
    // 40, 400 → 400 (the upper of two); then 40, 50, 60, 400, 2000 → 60: one slow pong does not take it.
    for (let i = 0; i < 5; i++) await vi.advanceTimersByTimeAsync(10_000)
    expect(client.latency).toBe(60)
    expect(seen).toContain(400)
    link.close()
    await vi.advanceTimersByTimeAsync(0)
    expect(client.latency).toBeUndefined()
    expect(seen.at(-1)).toBeUndefined()
    client.stop()
  })

  it('reads a short outage as connecting, and only a long one as closed', async () => {
    const first = fakeLink()
    let calls = 0
    const client = new ServiceClient(
      async () => {
        calls += 1
        if (calls === 1) return opened(first)
        throw new Error('no route')
      },
      { graceMs: 5000 },
    )
    const states: ConnState['status'][] = []
    client.onState((s) => states.push(s.status))
    client.start()
    await vi.advanceTimersByTimeAsync(0)
    expect(client.state.status).toBe('open')

    first.drop()
    await vi.advanceTimersByTimeAsync(3000)
    expect(states.slice(states.indexOf('open') + 1)).not.toContain('closed')

    await vi.advanceTimersByTimeAsync(10_000)
    expect(client.state.status).toBe('closed')
    client.stop()
  })

  it('goes from one computer to another without reading closed, unless the other cannot be reached', async () => {
    let reachable = true
    const client = new ServiceClient(async () => {
      if (!reachable) throw new Error('no route')
      return opened(fakeLink())
    })
    const states: ConnState['status'][] = []
    client.start()
    await vi.advanceTimersByTimeAsync(0)
    client.onState((s) => states.push(s.status))
    client.reconnect()
    // At once, not after a wait.
    await vi.advanceTimersByTimeAsync(0)
    expect(client.state.status).toBe('open')
    expect(states).not.toContain('closed')

    reachable = false
    client.reconnect()
    await vi.advanceTimersByTimeAsync(0)
    expect(client.state.status).toBe('closed')
    client.stop()
  })

  it('without a grace, says closed at once, as before', async () => {
    const client = new ServiceClient(async () => {
      throw new Error('no route')
    })
    client.start()
    await vi.advanceTimersByTimeAsync(0)
    expect(client.state.status).toBe('closed')
    client.stop()
  })

  it('a request made while reconnecting waits for the connection', async () => {
    const first = fakeLink()
    let calls = 0
    const client = new ServiceClient(
      async () => {
        calls += 1
        if (calls === 1) return opened(first)
        if (calls === 2) throw new Error('switching networks')
        return opened(fakeLink())
      },
      { graceMs: 15_000, waitOpenMs: 10_000 },
    )
    client.start()
    await vi.advanceTimersByTimeAsync(0)
    first.drop()
    await vi.advanceTimersByTimeAsync(0)
    const answer = client.request('fetch_agents')
    await vi.advanceTimersByTimeAsync(2000)
    await expect(answer).resolves.toMatchObject({ ok: true })
    client.stop()
  })

  it('drops an attempt a reconnect made stale', async () => {
    const links: ReturnType<typeof fakeLink>[] = []
    let release: (() => void) | undefined
    let calls = 0
    const client = new ServiceClient(async () => {
      calls += 1
      const link = fakeLink()
      links.push(link)
      if (calls === 1) await new Promise<void>((resolve) => (release = resolve))
      return opened(link)
    })
    client.start()
    await vi.advanceTimersByTimeAsync(0)
    client.reconnect()
    await vi.advanceTimersByTimeAsync(0)
    expect(client.state.status).toBe('open')
    const closed = vi.fn()
    void links[0].closed.then(closed)
    release?.()
    await vi.advanceTimersByTimeAsync(0)
    expect(closed).toHaveBeenCalled()
    expect(client.state.status).toBe('open')
    client.stop()
  })

  it('retries a lost session at once only if it lasted; a flapping one backs off', async () => {
    const links: ReturnType<typeof fakeLink>[] = []
    const client = new ServiceClient(
      async () => {
        const link = fakeLink()
        links.push(link)
        return opened(link)
      },
      { graceMs: Infinity, stableMs: 30_000 },
    )
    client.start()
    await vi.advanceTimersByTimeAsync(0)
    links[0].drop()
    await vi.advanceTimersByTimeAsync(0)
    expect(client.state).toMatchObject({ status: 'connecting', retryInMs: 250 })
    await vi.advanceTimersByTimeAsync(250)
    expect(client.state.status).toBe('open')

    // Lost again a second later: it did not last, so this one waits.
    await vi.advanceTimersByTimeAsync(1000)
    links[1].drop()
    await vi.advanceTimersByTimeAsync(0)
    const waited = client.state.status === 'connecting' ? (client.state.retryInMs ?? 0) : 0
    expect(waited).toBeGreaterThanOrEqual(800)
    await vi.advanceTimersByTimeAsync(waited)
    expect(client.state.status).toBe('open')

    // Up for 30 s: lost, it is retried at once again.
    await vi.advanceTimersByTimeAsync(30_000)
    links[2].drop()
    await vi.advanceTimersByTimeAsync(0)
    expect(client.state).toMatchObject({ status: 'connecting', retryInMs: 250 })
    client.stop()
  })

  it('keeps saying why while it reconnects, and never reads closed without a refusal', async () => {
    const client = new ServiceClient(
      async () => {
        throw new Error('relay unreachable')
      },
      { graceMs: Infinity },
    )
    const states: ConnState[] = []
    client.onState((s) => states.push(s))
    client.start()
    await vi.advanceTimersByTimeAsync(60_000)
    expect(states.some((s) => s.status === 'closed')).toBe(false)
    expect(states.filter((s) => s.status === 'connecting' && s.attempt > 0).every((s) => 'error' in s && s.error)).toBe(
      true,
    )
    client.stop()
  })

  it('a refusal is closed at once, whatever the grace', async () => {
    const client = new ServiceClient(async () => opened(fakeLink(true)), { graceMs: Infinity })
    client.start()
    await vi.advanceTimersByTimeAsync(0)
    expect(client.state).toMatchObject({ status: 'closed', error: 'too old' })
    client.stop()
  })
})
