// The documentation's pages: search (⌘K), light and dark, the menu on a
// phone, where the reader is on the page, and copying a command.

const $ = (id) => document.getElementById(id)
const root = document.documentElement
const keep = (key, value) => {
  try {
    localStorage.setItem(key, value)
  } catch {}
}

// Light and dark: the system's until chosen here.
$('theme').addEventListener('click', () => {
  const dark = root.dataset.theme ? root.dataset.theme === 'dark' : matchMedia('(prefers-color-scheme: dark)').matches
  root.dataset.theme = dark ? 'light' : 'dark'
  keep('aries.site.theme', root.dataset.theme)
})

// The home page opens in the language chosen here.
$('lang').addEventListener('click', () => keep('aries.site.lang', $('lang').dataset.lang))

const side = $('side')
$('menu').addEventListener('click', () => {
  $('menu').setAttribute('aria-expanded', side.classList.toggle('open'))
})
side.querySelector('[aria-current]')?.scrollIntoView({ block: 'nearest' })

// Copy a command.
for (const pre of document.querySelectorAll('pre')) {
  const button = document.createElement('button')
  button.className = 'copy'
  button.textContent = document.body.dataset.copy
  button.addEventListener('click', async () => {
    await navigator.clipboard.writeText(pre.querySelector('code').textContent.trimEnd())
    button.textContent = document.body.dataset.copied
    setTimeout(() => (button.textContent = document.body.dataset.copy), 1500)
  })
  pre.append(button)
}

// On this page: the last heading passed.
const heads = [...document.querySelectorAll('article :is(h2, h3)[id]')]
const marks = new Map([...document.querySelectorAll('.toc a')].map((a) => [decodeURIComponent(a.hash.slice(1)), a]))
const follow = () => {
  const end = innerHeight + scrollY >= document.body.scrollHeight - 4
  const now = end ? heads.at(-1) : heads.findLast((h) => h.getBoundingClientRect().top < 120)
  for (const [id, a] of marks) a.classList.toggle('now', id === now?.id)
}
addEventListener('scroll', follow, { passive: true })
follow()

// Search: every word of the query in a section, titles first.
const dialog = $('search')
const input = dialog.querySelector('input')
const list = dialog.querySelector('ul')
let index = null
let at = 0

const escape = (s) => s.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c])
const marked = (text, words) => {
  const any = new RegExp(`(${words.map((w) => w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|')})`, 'gi')
  return text
    .split(any)
    .map((part, n) => (n % 2 ? `<mark>${escape(part)}</mark>` : escape(part)))
    .join('')
}

function find() {
  const words = input.value.toLowerCase().split(/\s+/).filter(Boolean)
  at = 0
  if (!index || !words.length) return list.replaceChildren()
  const hits = []
  for (const e of index) {
    const page = e.p.toLowerCase()
    const head = e.h.toLowerCase()
    const text = e.t.toLowerCase()
    if (!words.every((w) => page.includes(w) || head.includes(w) || text.includes(w))) continue
    let score = 0
    for (const w of words)
      score += (head.includes(w) ? 6 : 0) + (page.includes(w) ? (e.h ? 2 : 8) : 0) + (text.includes(w) ? 1 : 0)
    hits.push([score, e])
  }
  hits.sort((a, b) => b[0] - a[0])
  list.innerHTML = hits
    .slice(0, 12)
    .map(([, e]) => {
      const first = Math.min(...words.map((w) => e.t.toLowerCase().indexOf(w)).filter((n) => n >= 0), e.t.length)
      const from = Math.max(0, first === e.t.length ? 0 : first - 36)
      const part = (from ? '…' : '') + e.t.slice(from, from + 120)
      return `<li><a href="${e.u}"><b>${marked(e.h ? `${e.p} › ${e.h}` : e.p, words)}</b>${marked(part, words)}</a></li>`
    })
    .join('')
  if (!hits.length) list.innerHTML = `<li class="none">${escape(document.body.dataset.none)}</li>`
  choose(0)
}
function choose(n) {
  const rows = [...list.querySelectorAll('a')]
  if (!rows.length) return
  at = (n + rows.length) % rows.length
  rows.forEach((a, i) => a.classList.toggle('now', i === at))
  rows[at].scrollIntoView({ block: 'nearest' })
}
async function openSearch() {
  if (!dialog.open) dialog.showModal()
  input.select()
  if (index) return
  index = await fetch(document.body.dataset.index).then((r) => r.json())
  find()
}
$('find').addEventListener('click', openSearch)
input.addEventListener('input', find)
input.addEventListener('keydown', (e) => {
  if (e.isComposing) return
  if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
    e.preventDefault()
    choose(at + (e.key === 'ArrowDown' ? 1 : -1))
  } else if (e.key === 'Enter') list.querySelectorAll('a')[at]?.click()
})
dialog.addEventListener('click', (e) => {
  if (e.target === dialog || e.target.closest('a')) dialog.close()
})
addEventListener('keydown', (e) => {
  if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k') {
    e.preventDefault()
    openSearch()
  } else if (e.key === '/' && !dialog.open && !/^(INPUT|TEXTAREA)$/.test(document.activeElement.tagName)) {
    e.preventDefault()
    openSearch()
  }
})
