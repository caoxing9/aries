const GLYPHS = '.:-=+*#%@/\\<>|~^'

function isMotionReduced(): boolean {
  if (typeof window === 'undefined') return true
  if (typeof document !== 'undefined' && document.documentElement.dataset.motion === 'reduced') return true
  return !!window.matchMedia?.('(prefers-reduced-motion: reduce)').matches
}

export function decodeInto(el: HTMLElement, text: string, delay: number, each: number): () => void {
  el.textContent = text
  const node = el.firstChild
  if (!node || isMotionReduced() || (typeof document !== 'undefined' && document.hidden)) return () => {}
  const range = document.createRange()
  let offset = 0
  const cells = Array.from(text, (char) => {
    range.setStart(node, offset)
    range.setEnd(node, (offset += char.length))
    return { char, width: range.getBoundingClientRect().width, span: document.createElement('span'), done: false }
  })
  for (const { span, width } of cells) {
    span.style.cssText = `display:inline-block;width:${width}px;text-align:center;white-space:pre;font-family:var(--font-mono,ui-monospace,Menlo,monospace)`
    span.textContent = ' '
  }
  el.replaceChildren(...cells.map((c) => c.span))
  const start = performance.now()
  let stopped = false

  const stop = () => {
    if (stopped) return
    stopped = true
    clearInterval(timer)
    if (typeof document !== 'undefined') document.removeEventListener('visibilitychange', onVisibility)
    el.textContent = text
  }

  const onVisibility = () => {
    if (typeof document !== 'undefined' && document.hidden) stop()
  }

  const tick = () => {
    if (isMotionReduced() || (typeof document !== 'undefined' && document.hidden)) {
      stop()
      return
    }
    const t = performance.now() - start
    for (let i = 0; i < cells.length; i++) {
      const cell = cells[i]
      if (cell.done) continue
      if (t > delay + i * each) {
        cell.span.textContent = cell.char
        cell.span.style.fontFamily = 'inherit'
        cell.done = true
      } else if (cell.char !== ' ' && t > i * each * 0.5) {
        cell.span.textContent = GLYPHS[Math.floor(Math.random() * GLYPHS.length)]
      }
    }
    if (t > delay + cells.length * each) stop()
  }

  if (typeof document !== 'undefined') document.addEventListener('visibilitychange', onVisibility)
  const timer = setInterval(tick, 45)
  return stop
}
