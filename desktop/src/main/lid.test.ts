import { describe, expect, it, vi } from 'vitest'
import { createSerialQueue, installScript, lidWanted, sudoersRule } from './lid'

describe('lid', () => {
  it('holds sleep off only while agents run, and on battery only when always', () => {
    expect(lidWanted('off', true, false)).toBe(false)
    expect(lidWanted('power', false, false)).toBe(false)
    expect(lidWanted('power', true, false)).toBe(true)
    expect(lidWanted('power', true, true)).toBe(false)
    expect(lidWanted('always', true, true)).toBe(true)
  })

  it('lets the user run the two pmset commands and nothing else', () => {
    const rule = sudoersRule('jane.doe')
    expect(rule).toContain(
      'jane.doe ALL=(root) NOPASSWD: /usr/bin/pmset -a disablesleep 1, /usr/bin/pmset -a disablesleep 0\n',
    )
    expect(rule.split('\n').filter((l) => l && !l.startsWith('#'))).toHaveLength(1)
    expect(() => sudoersRule('x ALL=(ALL) ALL #')).toThrow()
  })

  it('checks the rule before it goes in place, root-owned and read-only', () => {
    const script = installScript("/tmp/it's here")
    expect(script.startsWith('/usr/sbin/visudo -cf ')).toBe(true)
    expect(script).toContain("'/tmp/it'\\''s here'")
    expect(script).toContain('/usr/bin/install -m 0440 -o root -g wheel')
    expect(script.indexOf('visudo')).toBeLessThan(script.indexOf('install'))
  })

  it('does not poison future transitions when a queued transition throws', async () => {
    const onError = vi.fn()
    const enqueue = createSerialQueue(onError)
    const order: string[] = []
    await enqueue(async () => {
      order.push('first')
      throw new Error('disk error')
    })
    await enqueue(async () => {
      order.push('second')
    })
    expect(onError).toHaveBeenCalledTimes(1)
    expect(order).toEqual(['first', 'second'])
  })
})
