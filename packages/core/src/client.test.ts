import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { type ConnState, type Link, type Opened, ServiceClient } from './client'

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

  it('a request that times out on a link gone silent replaces the link instead of leaving it open', async () => {
    const links: (Link & { silent: boolean; closedAt?: number })[] = []
    const client = new ServiceClient(
      async () => {
        let listener: (frame: string | Uint8Array) => void = () => {}
        let end: () => void = () => {}
        const link: Link & { silent: boolean; closedAt?: number } = {
          silent: links.length === 0,
          send(frame) {
            const parsed = JSON.parse(frame as string) as {
              type: string
              message?: { type: string; requestId: string }
            }
            const say = (message: unknown) =>
              void Promise.resolve().then(() => listener(JSON.stringify({ type: 'session', message })))
            if (parsed.type === 'hello')
              setTimeout(() => say({ type: 'status', payload: { status: 'server_info' } }), link.silent ? 6000 : 0)
            else if (link.silent) return
            else if (parsed.type === 'ping')
              void Promise.resolve().then(() => listener(JSON.stringify({ type: 'pong' })))
            else if (parsed.type === 'session' && parsed.message)
              say({
                type: `${parsed.message.type}_response`,
                payload: { requestId: parsed.message.requestId, ok: true },
              })
          },
          onFrame: (l) => (listener = l),
          close: () => {
            link.closedAt ??= Date.now()
            end()
          },
          closed: new Promise<void>((resolve) => (end = resolve)),
        }
        links.push(link)
        return opened(link)
      },
      { pingMs: 10_000, deadMs: 25_000, graceMs: Infinity },
    )
    client.start()
    await vi.advanceTimersByTimeAsync(6000)
    expect(client.state.status).toBe('open')
    const started = Date.now()
    const answer = client.request('project.list.request')
    const failed = expect(answer).rejects.toThrow('project.list.request timed out')
    await vi.advanceTimersByTimeAsync(30_000)
    await failed
    expect(links[0].closedAt! - started).toBeLessThanOrEqual(30_000)
    await vi.advanceTimersByTimeAsync(10)
    expect(client.state.status).toBe('open')
    await expect(client.request('project.list.request')).resolves.toMatchObject({ ok: true })
    client.stop()
  })

  it('a request that times out while the link still answers leaves the link alone', async () => {
    let listener: (frame: string | Uint8Array) => void = () => {}
    let end: () => void = () => {}
    const link: Link = {
      send(frame) {
        const type = (JSON.parse(frame as string) as { type: string }).type
        if (type === 'hello')
          void Promise.resolve().then(() =>
            listener(
              JSON.stringify({ type: 'session', message: { type: 'status', payload: { status: 'server_info' } } }),
            ),
          )
        if (type === 'ping') void Promise.resolve().then(() => listener(JSON.stringify({ type: 'pong' })))
      },
      onFrame: (l) => (listener = l),
      close: () => end(),
      closed: new Promise<void>((resolve) => (end = resolve)),
    }
    const opens = vi.fn(async () => opened(link))
    const client = new ServiceClient(opens, { pingMs: 10_000, deadMs: 25_000 })
    client.start()
    await vi.advanceTimersByTimeAsync(0)
    const answer = client.request('slow.request')
    const failed = expect(answer).rejects.toThrow('slow.request timed out')
    await vi.advanceTimersByTimeAsync(30_000)
    await failed
    expect(client.state.status).toBe('open')
    expect(opens).toHaveBeenCalledTimes(1)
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

    await vi.advanceTimersByTimeAsync(1000)
    links[1].drop()
    await vi.advanceTimersByTimeAsync(0)
    const waited = client.state.status === 'connecting' ? (client.state.retryInMs ?? 0) : 0
    expect(waited).toBeGreaterThanOrEqual(800)
    await vi.advanceTimersByTimeAsync(waited)
    expect(client.state.status).toBe('open')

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

  describe('back from a suspension', () => {
    function suspendable(answers: () => boolean) {
      let listener: (frame: string | Uint8Array) => void = () => {}
      let end: () => void = () => {}
      const link: Link = {
        send(frame) {
          const { type } = JSON.parse(frame as string) as { type: string }
          const reply =
            type === 'hello'
              ? { type: 'session', message: { type: 'status', payload: { status: 'server_info' } } }
              : { type: 'pong' }
          if (type === 'hello' || answers()) setTimeout(() => listener(JSON.stringify(reply)), 20)
        },
        onFrame: (l) => (listener = l),
        close: vi.fn(() => end()),
        closed: new Promise<void>((resolve) => (end = resolve)),
      }
      return link
    }

    async function resumed(answers: boolean) {
      let suspended = false
      const links: Link[] = []
      const client = new ServiceClient(
        async () => {
          const link = suspendable(() => !suspended || answers)
          links.push(link)
          return opened(link)
        },
        { pingMs: 10_000, deadMs: 25_000, graceMs: Infinity },
      )
      client.start()
      await vi.advanceTimersByTimeAsync(100)
      suspended = true
      vi.setSystemTime(Date.now() + 120_000)
      await vi.advanceTimersByTimeAsync(10_000)
      return { client, links }
    }

    it('keeps a connection that still answers', async () => {
      const { client, links } = await resumed(true)
      await vi.advanceTimersByTimeAsync(5000)
      expect(links).toHaveLength(1)
      expect(links[0].close).not.toHaveBeenCalled()
      expect(client.state.status).toBe('open')
      client.stop()
    })

    it('replaces one that does not, within seconds', async () => {
      const { client, links } = await resumed(false)
      await vi.advanceTimersByTimeAsync(3000)
      expect(links[0].close).toHaveBeenCalled()
      expect(links).toHaveLength(2)
      client.stop()
    })
  })

  it('a check leaves an attempt under way alone, and a changed path starts it over', async () => {
    let calls = 0
    const client = new ServiceClient(() => {
      calls += 1
      return new Promise<Opened>(() => {})
    })
    client.start()
    await vi.advanceTimersByTimeAsync(0)
    client.check()
    expect(calls).toBe(1)
    client.pathChanged()
    expect(calls).toBe(2)
    client.stop()
  })

  it('a check does not wait out the backoff', async () => {
    let calls = 0
    const client = new ServiceClient(async () => {
      calls += 1
      throw new Error('no route')
    })
    client.start()
    await vi.advanceTimersByTimeAsync(0)
    expect(calls).toBe(1)
    client.check()
    expect(calls).toBe(2)
    client.stop()
  })
})
