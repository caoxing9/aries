// Finding things by a few typed letters: the palette, Search, History and
// the filters. Every word typed must be found in one of the fields; the
// first field (the name) counts for more than the rest (project, folder).

/** How one word sits in a text: 0 not at all, higher is better. */
function wordScore(word: string, text: string): number {
  const t = text.toLowerCase()
  if (!t) return 0
  if (t === word) return 6
  if (t.startsWith(word)) return 5
  const at = t.indexOf(word)
  if (at > 0) {
    // At the start of one of its words (`new-feature`, `My project`).
    return /[\s\-_/.:·(]/.test(t[at - 1]) ? 4 : 3
  }
  // The letters in order (`nwws` for `new workspace`), for words long enough to mean it.
  if (word.length >= 2) {
    let i = 0
    for (const c of t) if (c === word[i]) i++
    if (i === word.length) return 1
  }
  return 0
}

/**
 * How well `query` matches: higher is better, 0 when some word of it is
 * nowhere. An empty query matches everything a little.
 */
export function score(query: string, fields: (string | undefined)[]): number {
  const words = query.trim().toLowerCase().split(/\s+/).filter(Boolean)
  if (words.length === 0) return 1
  let total = 0
  for (const word of words) {
    let best = 0
    fields.forEach((field, i) => {
      if (!field) return
      const s = wordScore(word, field) * (i === 0 ? 1 : 0.6)
      if (s > best) best = s
    })
    if (best === 0) return 0
    total += best
  }
  return total
}

/** The items that match, best first; ties keep their order. */
export function rank<T>(items: T[], query: string, fields: (item: T) => (string | undefined)[]): T[] {
  if (!query.trim()) return items
  return items
    .map((item, i) => ({ item, i, s: score(query, fields(item)) }))
    .filter((x) => x.s > 0)
    .sort((a, b) => b.s - a.s || a.i - b.i)
    .map((x) => x.item)
}
