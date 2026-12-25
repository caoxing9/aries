import { extOf, isPicture } from '@aries/core/text'
import type { Artifact } from './store'

const MARKDOWN = new Set(['md', 'markdown', 'mdx'])
const TEXT = new Set([
  'txt',
  'log',
  'csv',
  'tsv',
  'json',
  'jsonl',
  'yaml',
  'yml',
  'toml',
  'ini',
  'xml',
  'env',
  'ts',
  'tsx',
  'js',
  'jsx',
  'mjs',
  'cjs',
  'py',
  'rs',
  'go',
  'rb',
  'java',
  'kt',
  'swift',
  'c',
  'h',
  'cpp',
  'cs',
  'php',
  'sh',
  'zsh',
  'bash',
  'sql',
  'css',
  'scss',
  'vue',
  'svelte',
  'diff',
  'patch',
])
export const textKind = (a: Artifact): 'markdown' | 'text' | null => {
  const ext = extOf(a.name || a.path) || a.extension.replace(/^\./, '').toLowerCase()
  return MARKDOWN.has(ext) ? 'markdown' : TEXT.has(ext) ? 'text' : null
}

export function shownHere(a: Artifact): boolean {
  const ext = extOf(a.name || a.path) || a.extension.replace(/^\./, '').toLowerCase()
  return (
    a.kind === 'image' ||
    a.kind === 'page' ||
    a.kind === 'video' ||
    isPicture(ext) ||
    ['html', 'htm', 'pdf'].includes(ext) ||
    !!textKind(a)
  )
}
