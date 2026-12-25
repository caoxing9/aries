function wordScore(word: string, text: string): number {
  const t = text.toLowerCase()
  if (!t) return 0
  if (t === word) return 6
  if (t.startsWith(word)) return 5
  const at = t.indexOf(word)
  if (at > 0) {
    return /[\s\-_/.:·(]/.test(t[at - 1]) ? 4 : 3
  }
  if (word.length >= 2) {
    let i = 0
    for (const c of t) if (c === word[i]) i++
    if (i === word.length) return 1
  }
  return 0
}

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

export function rank<T>(items: T[], query: string, fields: (item: T) => (string | undefined)[]): T[] {
  if (!query.trim()) return items
  return items
    .map((item, i) => ({ item, i, s: score(query, fields(item)) }))
    .filter((x) => x.s > 0)
    .sort((a, b) => b.s - a.s || a.i - b.i)
    .map((x) => x.item)
}
