// The documentation site: Markdown in src/{en,zh} made into plain HTML pages,
// committed, since GitHub Pages serves docs/ as it is.
//
//   node docs/docs/build.mjs           writes the pages, the search data and ../sitemap.xml
//   node docs/docs/build.mjs --check   fails when what is committed is out of date
//
// A page is its first heading (the title), the paragraph under it (the lead,
// also its description) and the rest. Besides GitHub's Markdown:
//   ![alt](shot:memory)     a screenshot in both modes (../screenshots/app, else ../screenshots)
//   ![alt](shot:review+phone-review)  the same with the iPhone's picture in front
//   phones' pictures alone in a paragraph stand in a row
//   > [!NOTE] / [!WARNING]  a callout
//   `⌘K`                    keys, drawn as keys
// Links between pages name the .md file, so they work on GitHub too; a link
// to a page or a heading that does not exist fails the build.
// The Markdown packages are the workspace's (`pnpm install`).

import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { toHtml } from 'hast-util-to-html'
import { fromMarkdown } from 'mdast-util-from-markdown'
import { gfmFromMarkdown } from 'mdast-util-gfm'
import { toHast } from 'mdast-util-to-hast'
import { toString } from 'mdast-util-to-string'
import { gfm } from 'micromark-extension-gfm'

const here = dirname(fileURLToPath(import.meta.url))
const check = process.argv.includes('--check')
const SITE = 'https://caoxing9.github.io/aries/'

// The sidebar: groups of pages, in reading order.
const NAV = [
  [{ en: 'Get started', zh: '开始使用' }, ['index', 'install', 'quick-start', 'phone', 'another-computer']],
  [
    { en: 'Work with agents', zh: '和智能体一起工作' },
    ['conversations', 'permissions', 'several-agents', 'review', 'files-terminals', 'artifacts'],
  ],
  [{ en: 'Shared by every agent', zh: '所有智能体共用' }, ['memory', 'skills-mcp', 'secrets', 'computer-use']],
  [{ en: 'Day to day', zh: '日常使用' }, ['automations', 'usage', 'notifications', 'dictation']],
  [{ en: 'Reference', zh: '参考' }, ['agents', 'shortcuts', 'data-security', 'troubleshooting']],
]
const ORDER = NAV.flatMap(([, slugs]) => slugs)

const LANGS = {
  en: {
    dir: '',
    html: 'en',
    other: 'zh',
    otherName: '中文',
    site: 'Aries Docs',
    docs: 'Docs',
    search: 'Search',
    placeholder: 'Search the docs',
    none: 'Nothing found',
    toc: 'On this page',
    prev: 'Previous',
    next: 'Next',
    edit: 'Edit this page on GitHub',
    menu: 'Menu',
    theme: 'Switch between light and dark',
    home: 'Home',
    download: 'Download',
    copy: 'Copy',
    copied: 'Copied',
    note: 'Note',
    warning: 'Careful',
    skip: 'Skip to the text',
  },
  zh: {
    dir: 'zh/',
    html: 'zh-CN',
    other: 'en',
    otherName: 'English',
    site: 'Aries 文档',
    docs: '文档',
    search: '搜索',
    placeholder: '搜索文档',
    none: '没有找到',
    toc: '本页内容',
    prev: '上一篇',
    next: '下一篇',
    edit: '在 GitHub 上编辑此页',
    menu: '目录',
    theme: '切换浅色和深色',
    home: '首页',
    download: '下载',
    copy: '复制',
    copied: '已复制',
    note: '提示',
    warning: '注意',
    skip: '跳到正文',
  },
}

const esc = (s) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')
const slugOf = (text) =>
  text
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s-]/gu, '')
    .trim()
    .replace(/\s+/g, '-')
const walk = (node, visit, parent) => {
  visit(node, parent)
  for (const child of [...(node.children ?? [])]) walk(child, visit, node)
}
const KEYS = /^([⌘⇧⌥⌃]+(\S|Space|Return|Tab|1–9)?|Return|Esc|Tab|Fn|Space|[↑↓])$/

const errors = []

/** Every page of a language, read: title, lead, headings, HTML, and its text for search. */
function read(lang) {
  const pages = new Map()
  for (const slug of ORDER) {
    const path = join(here, 'src', lang, `${slug}.md`)
    if (!existsSync(path)) {
      errors.push(`${lang}/${slug}.md is missing`)
      continue
    }
    const tree = fromMarkdown(readFileSync(path, 'utf8'), {
      extensions: [gfm()],
      mdastExtensions: [gfmFromMarkdown()],
    })
    const [h1, lead, ...rest] = tree.children
    if (h1?.type !== 'heading' || h1.depth !== 1 || lead?.type !== 'paragraph') {
      errors.push(`${lang}/${slug}.md does not start with a title and a lead`)
      continue
    }
    const headings = []
    const sections = [{ id: '', title: '', text: '' }]
    for (const node of rest) {
      if (node.type === 'heading') {
        const title = toString(node)
        let id = slugOf(title)
        while (headings.some((h) => h.id === id)) id += '-2'
        headings.push({ id, title, depth: node.depth })
        node.data = { hProperties: { id } }
        sections.push({ id, title, text: '' })
      } else {
        const words = []
        walk(node, (n) => {
          if (n.type === 'text' || n.type === 'inlineCode' || n.type === 'code') words.push(n.value)
          if (['paragraph', 'tableCell', 'listItem'].includes(n.type)) words.push(' ')
        })
        sections.at(-1).text += ` ${words.join('')}`
      }
    }
    pages.set(slug, { slug, title: toString(h1), lead, description: toString(lead), rest, headings, sections })
  }
  for (const slug of readdirSync(join(here, 'src', lang)))
    if (slug.endsWith('.md') && !ORDER.includes(slug.slice(0, -3))) errors.push(`${lang}/${slug} is not in the sidebar`)
  return pages
}

/** A page's nodes as HTML, `up` the way from the page to docs/docs/. */
function render(nodes, lang, pages, page, up) {
  const t = LANGS[lang]
  const hast = toHast({ type: 'root', children: nodes })
  walk(hast, (node, parent) => {
    if (node.type !== 'element') return
    const p = node.properties
    if (node.tagName === 'a' && p.href && !/^(https?|mailto):/.test(p.href)) {
      const [file, hash] = p.href.split('#')
      const target = file ? pages.get(file.replace(/\.md$/, '')) : page
      const id = hash && decodeURIComponent(hash)
      if (!target || (id && !target.headings.some((h) => h.id === id)))
        errors.push(`${lang}/${page.slug}.md links to ${decodeURIComponent(p.href)}, which does not exist`)
      p.href = (file ? file.replace(/\.md$/, '.html') : '') + (hash ? `#${hash}` : '')
    }
    if (node.tagName === 'code' && parent?.tagName !== 'pre' && KEYS.test(node.children[0]?.value ?? '')) {
      node.tagName = 'kbd'
    }
    if (node.tagName === 'img' && p.src.startsWith('shot:')) {
      const names = p.src.slice(5).split('+')
      const picture = (name, mode) => {
        const file = [`screenshots/app/${name}-${mode}.webp`, `screenshots/${name}-${mode}.webp`].find((f) =>
          existsSync(join(here, '..', f)),
        )
        const path = file && join(here, '..', file)
        if (!file) {
          errors.push(`${lang}/${page.slug}.md shows ${name}-${mode}, which does not exist`)
          return null
        }
        const [width, height] = webpSize(path)
        return {
          type: 'element',
          tagName: 'img',
          properties: {
            src: `${up}../${file}`,
            alt: p.alt,
            width,
            height,
            loading: 'lazy',
            decoding: 'async',
            className: [`on-${mode}`, ...(name.startsWith('phone-') ? ['phone'] : [])],
          },
          children: [],
        }
      }
      node.tagName = 'span'
      node.properties = { className: ['shot', ...(names.length > 1 ? ['with-phone'] : [])] }
      node.children = names.flatMap((name) => [picture(name, 'light'), picture(name, 'dark')]).filter(Boolean)
      if (names[0].startsWith('phone-')) parent.properties.className = ['phones']
    }
    if (/^h[23]$/.test(node.tagName) && p.id) {
      node.children.push({
        type: 'element',
        tagName: 'a',
        properties: { className: ['anchor'], href: `#${encodeURIComponent(p.id)}`, ariaLabel: '#' },
        children: [{ type: 'text', value: '#' }],
      })
    }
    if (node.tagName === 'blockquote') {
      const first = node.children.find((c) => c.tagName === 'p')
      const text = first?.children[0]
      const kind = /^\[!(NOTE|WARNING)\]\s*/.exec(text?.value ?? '')
      if (kind) {
        text.value = text.value.slice(kind[0].length)
        node.tagName = 'aside'
        node.properties = { className: ['callout', kind[1].toLowerCase()] }
        node.children.unshift({
          type: 'element',
          tagName: 'strong',
          properties: {},
          children: [{ type: 'text', value: t[kind[1].toLowerCase()] }],
        })
      }
    }
    if (node.tagName === 'table' && !p.wrapped) {
      const table = { ...node, properties: { ...p, wrapped: true } }
      node.tagName = 'div'
      node.properties = { className: ['table'] }
      node.children = [table]
    }
  })
  walk(hast, (node) => {
    if (node.properties) delete node.properties.wrapped
  })
  return toHtml(hast)
}

/** A lossy or extended WebP's width and height. */
function webpSize(path) {
  const b = readFileSync(path)
  const kind = b.toString('latin1', 12, 16)
  if (kind === 'VP8X') return [b.readUIntLE(24, 3) + 1, b.readUIntLE(27, 3) + 1]
  if (kind === 'VP8 ') return [b.readUInt16LE(26) & 0x3fff, b.readUInt16LE(28) & 0x3fff]
  const bits = b.readUInt32LE(21)
  return [(bits & 0x3fff) + 1, ((bits >> 14) & 0x3fff) + 1]
}

const ICONS = {
  search: '<circle cx="11" cy="11" r="7"/><path d="m20 20-4-4"/>',
  menu: '<path d="M4 7h16M4 12h16M4 17h16"/>',
  moon: '<path d="M20 14.5A8 8 0 0 1 9.5 4a8 8 0 1 0 10.5 10.5Z"/>',
}
const icon = (name) =>
  `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${ICONS[name]}</svg>`

const file = (lang, slug) => `${LANGS[lang].dir}${slug}.html`
const url = (lang, slug) => `${SITE}docs/${LANGS[lang].dir}${slug === 'index' ? '' : `${slug}.html`}`

function html(lang, pages, page) {
  const t = LANGS[lang]
  const up = t.dir ? '../' : ''
  const at = ORDER.indexOf(page.slug)
  const beside = (slug, word, cls) =>
    slug && pages.has(slug)
      ? `<a class="${cls}" href="${slug}.html"><small>${word}</small>${esc(pages.get(slug).title)}</a>`
      : '<span></span>'
  const title = page.slug === 'index' ? t.site : `${page.title} · ${t.site}`
  const nav = NAV.map(
    ([name, slugs]) =>
      `<h2>${name[lang]}</h2>\n<ul>\n${slugs
        .filter((s) => pages.has(s))
        .map(
          (s) =>
            `<li><a href="${s}.html"${s === page.slug ? ' aria-current="page"' : ''}>${esc(pages.get(s).title)}</a></li>`,
        )
        .join('\n')}\n</ul>`,
  ).join('\n')
  const toc = page.headings
    .filter((h) => h.depth <= 3)
    .map((h) => `<li class="d${h.depth}"><a href="#${encodeURIComponent(h.id)}">${esc(h.title)}</a></li>`)
    .join('\n')
  return `<!doctype html>
<!-- Made by docs/docs/build.mjs from src/${lang}/${page.slug}.md: edit that and run it again. -->
<html lang="${t.html}">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${esc(title)}</title>
<meta name="description" content="${esc(page.description)}">
<link rel="canonical" href="${url(lang, page.slug)}">
<link rel="alternate" hreflang="en" href="${url('en', page.slug)}">
<link rel="alternate" hreflang="zh-CN" href="${url('zh', page.slug)}">
<link rel="alternate" hreflang="x-default" href="${url('en', page.slug)}">
<meta property="og:type" content="article">
<meta property="og:site_name" content="Aries">
<meta property="og:url" content="${url(lang, page.slug)}">
<meta property="og:title" content="${esc(title)}">
<meta property="og:description" content="${esc(page.description)}">
<meta property="og:image" content="${SITE}og.jpg">
<meta name="twitter:card" content="summary_large_image">
<link rel="icon" href="${up}../icon.png">
<link rel="stylesheet" href="${up}docs.css">
<script>try{var m=localStorage.getItem('aries.site.theme');if(m)document.documentElement.dataset.theme=m}catch(e){}</script>
<script src="${up}docs.js" defer></script>
</head>
<body data-index="${up}search-${lang}.json" data-none="${t.none}" data-copy="${t.copy}" data-copied="${t.copied}">
<a class="skip" href="#text">${t.skip}</a>
<header class="top">
<button class="icon" id="menu" aria-label="${t.menu}" aria-expanded="false" aria-controls="side">${icon('menu')}</button>
<a class="brand" href="${up}../"><img src="${up}../icon.png" alt="" width="26" height="26">Aries</a>
<a class="section" href="index.html">${t.docs}</a>
<button class="find" id="find">${icon('search')}<span>${t.search}</span><kbd>⌘K</kbd></button>
<nav class="links">
<a class="wide" href="${up}../">${t.home}</a>
<a class="wide" href="https://github.com/caoxing9/aries">GitHub</a>
<a id="lang" href="${up}${file(t.other, page.slug)}" lang="${LANGS[t.other].html}" hreflang="${LANGS[t.other].html}" data-lang="${t.other}">${t.otherName}</a>
<button class="icon" id="theme" aria-label="${t.theme}" title="${t.theme}">${icon('moon')}</button>
<a class="download" href="${up}../#download">${t.download}</a>
</nav>
</header>
<div class="frame">
<nav class="side" id="side" aria-label="${t.docs}">
${nav}
</nav>
<main id="text">
<article>
<h1>${esc(page.title)}</h1>
<div class="lead">${render([page.lead], lang, pages, page, up)}</div>
${render(page.rest, lang, pages, page, up)}
</article>
<footer>
<a class="edit" href="https://github.com/caoxing9/aries/edit/main/docs/docs/src/${lang}/${page.slug}.md">${t.edit}</a>
<div class="beside">
${beside(ORDER[at - 1], t.prev, 'prev')}
${beside(ORDER[at + 1], t.next, 'next')}
</div>
</footer>
</main>
<nav class="toc" aria-label="${t.toc}">${toc && `<h2>${t.toc}</h2>\n<ul>\n${toc}\n</ul>`}</nav>
</div>
<dialog id="search" aria-label="${t.search}">
<label>${icon('search')}<input type="search" placeholder="${t.placeholder}" autocomplete="off" spellcheck="false" aria-label="${t.placeholder}"></label>
<ul></ul>
</dialog>
</body>
</html>
`
}

const output = new Map()
for (const lang of Object.keys(LANGS)) {
  const pages = read(lang)
  for (const page of pages.values()) output.set(join(here, file(lang, page.slug)), html(lang, pages, page))
  const index = [...pages.values()].flatMap((page) =>
    page.sections.map((s) => ({
      p: page.title,
      u: `${page.slug}.html${s.id && `#${encodeURIComponent(s.id)}`}`,
      h: s.title,
      t: (s.id ? s.text : `${page.description} ${s.text}`).replace(/\s+/g, ' ').trim(),
    })),
  )
  output.set(join(here, `search-${lang}.json`), `[\n${index.map((e) => JSON.stringify(e)).join(',\n')}\n]\n`)
}
const urls = [
  SITE,
  `${SITE}privacy.html`,
  ...Object.keys(LANGS).flatMap((lang) => ORDER.map((slug) => url(lang, slug))),
]
output.set(
  join(here, '..', 'sitemap.xml'),
  `<?xml version="1.0" encoding="UTF-8"?>
<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">
${urls.map((u) => `  <url><loc>${u}</loc></url>`).join('\n')}
</urlset>
`,
)

// Pages whose source is gone.
const old = ['', 'zh'].flatMap((dir) =>
  readdirSync(join(here, dir))
    .filter((f) => f.endsWith('.html'))
    .map((f) => join(here, dir, f))
    .filter((path) => !output.has(path)),
)

if (errors.length) {
  console.error(errors.join('\n'))
  process.exit(1)
}
if (check) {
  const stale = [...output].filter(([path, text]) => !existsSync(path) || readFileSync(path, 'utf8') !== text)
  for (const path of [...stale.map(([p]) => p), ...old]) console.error(`out of date: ${path}`)
  if (stale.length || old.length) process.exit(1)
  console.log(`${output.size} files up to date`)
} else {
  mkdirSync(join(here, 'zh'), { recursive: true })
  for (const [path, text] of output) writeFileSync(path, text)
  for (const path of old) rmSync(path)
  console.log(`wrote ${output.size} files`)
}
