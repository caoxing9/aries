// Text that settles out of ASCII noise, a character after another.

const GLYPHS = '.:-=+*#%@/\\<>|~^'

/** Puts `text` in `el`, each character spinning through ASCII in a box of its own width until it settles. Returns its stop. */
export function decodeInto(el: HTMLElement, text: string, delay: number, each: number): () => void {
  el.textContent = text
  const node = el.firstChild
  if (!node || window.matchMedia('(prefers-reduced-motion: reduce)').matches) return () => {}
  const range = document.createRange()
  let offset = 0
  const cells = Array.from(text, (char) => {
    range.setStart(node, offset)
    range.setEnd(node, (offset += char.length))
    return { char, width: range.getBoundingClientRect().width, span: document.createElement('span') }
  })
  for (const { span, width } of cells) {
    span.style.cssText = `display:inline-block;width:${width}px;text-align:center;white-space:pre;font-family:var(--font-mono,ui-monospace,Menlo,monospace)`
    span.textContent = ' '
  }
  el.replaceChildren(...cells.map((c) => c.span))
  const start = performance.now()
  const tick = () => {
    const t = performance.now() - start
    cells.forEach(({ char, span }, i) => {
      if (t > delay + i * each) {
        span.textContent = char
        span.style.fontFamily = 'inherit'
      } else if (char !== ' ' && t > i * each * 0.5)
        span.textContent = GLYPHS[Math.floor(Math.random() * GLYPHS.length)]
    })
    if (t > delay + cells.length * each) stop()
  }
  const timer = setInterval(tick, 45)
  const stop = () => {
    clearInterval(timer)
    el.textContent = text
  }
  return stop
}
