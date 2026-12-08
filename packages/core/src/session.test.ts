import { describe, expect, it } from 'vitest'
import { type Link, type Opened, ServiceClient } from './client'
import { createSession, type Timeline } from './session'

type Message = { type: string; requestId: string }

/** A link the test drives: the hello answered, each request answered `ok`, the timeline's when the test says. */
function fakeLink() {
  let listener: (frame: string | Uint8Array) => void = () => {}
  let end: () => void = () => {}
  const closed = new Promise<void>((resolve) => (end = resolve))
  const say = (message: unknown) =>
    void Promise.resolve().then(() => listener(JSON.stringify({ type: 'session', message })))
  const timelineAsks: Message[] = []
  const link: Link = {
    send(frame) {
      const parsed = JSON.parse(frame as string) as { type: string; message?: Message }
      if (parsed.type === 'hello') say({ type: 'status', payload: { status: 'server_info', hostname: 'mac' } })
      else if (parsed.message?.type === 'fetch_agent_timeline_request') timelineAsks.push(parsed.message)
      else if (parsed.message?.requestId)
        say({ type: `${parsed.message.type}_response`, payload: { requestId: parsed.message.requestId, ok: true } })
    },
    onFrame: (l) => (listener = l),
    close: () => end(),
    closed,
  }
  return {
    link,
    timelineAsks,
    /** The service's answer to every timeline request so far. */
    answerTimelines() {
      for (const ask of timelineAsks.splice(0))
        say({ type: 'fetch_agent_timeline_response', payload: { requestId: ask.requestId, entries: [] } })
    },
  }
}

const settle = async () => {
  for (let i = 0; i < 20; i++) await Promise.resolve()
}

const kept: Timeline = { items: [], hasOlder: false, loading: false, loadingOlder: false }

describe('a conversation opened', () => {
  it('with rows kept from before says it is refreshing until the latest ones come', async () => {
    const fake = fakeLink()
    const client = new ServiceClient(async (): Promise<Opened> => ({
      link: fake.link,
      hello: { type: 'hello' },
      url: 'x',
    }))
    const session = createSession(client, { notify: () => {}, watching: () => false }, { timelines: { a: kept } })
    session.start()
    await settle()
    expect(client.state.status).toBe('open')

    session.openAgent('a')
    await settle()
    expect(fake.timelineAsks).toHaveLength(1)
    // The kept rows stay as they are (no full-screen loading), marked as being brought up to date.
    expect(session.store.getState().timelines.a).toMatchObject({ loading: false, refreshing: true })

    fake.answerTimelines()
    await settle()
    expect(session.store.getState().timelines.a).toMatchObject({ loading: false, refreshing: false })
    client.stop()
  })

  it('with nothing kept loads, and is not refreshing', async () => {
    const fake = fakeLink()
    const client = new ServiceClient(async (): Promise<Opened> => ({
      link: fake.link,
      hello: { type: 'hello' },
      url: 'x',
    }))
    const session = createSession(client, { notify: () => {}, watching: () => false })
    session.start()
    await settle()

    session.openAgent('a')
    await settle()
    expect(session.store.getState().timelines.a).toMatchObject({ loading: true })
    expect(session.store.getState().timelines.a?.refreshing).toBeFalsy()

    fake.answerTimelines()
    await settle()
    expect(session.store.getState().timelines.a).toMatchObject({ loading: false, refreshing: false })
    client.stop()
  })
})
