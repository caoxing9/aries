export interface History<T> {
  back: T[]
  current: T
  forward: T[]
}

export const HISTORY_LIMIT = 50

export function startHistory<T>(current: T): History<T> {
  return { back: [], current, forward: [] }
}

export function visit<T>(history: History<T>, view: T, same: (a: T, b: T) => boolean): History<T> {
  if (same(history.current, view)) return { ...history, current: view }
  return { back: [...history.back, history.current].slice(-HISTORY_LIMIT), current: view, forward: [] }
}

export function step<T>(
  history: History<T>,
  direction: 'back' | 'forward',
  valid: (view: T) => boolean,
): History<T> | null {
  const from = direction === 'back' ? [...history.back] : [...history.forward]
  while (from.length) {
    const view = direction === 'back' ? from.pop()! : from.shift()!
    if (!valid(view)) continue
    return direction === 'back'
      ? { back: from, current: view, forward: [history.current, ...history.forward] }
      : { back: [...history.back, history.current], current: view, forward: from }
  }
  return null
}
