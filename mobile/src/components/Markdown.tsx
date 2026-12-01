// A reply's Markdown, drawn natively (headings, lists, code with its
// colours, tables, links), in the theme's colours; selectable, and
// streamed in as it is written.

import * as WebBrowser from 'expo-web-browser'
import { useMemo } from 'react'
import { EnrichedMarkdownText, type MarkdownStyle } from 'react-native-enriched-markdown'
import { useCSSVariable } from 'uniwind'
import { useTextScale } from '@/features/settings/store'

const MONO = 'Menlo'

function useColors() {
  const names = ['foreground', 'muted-foreground', 'primary', 'secondary', 'border', 'muted'] as const
  const values = useCSSVariable(names.map((n) => `--color-${n}`))
  return Object.fromEntries(names.map((n, i) => [n, String(values[i] ?? '')])) as Record<(typeof names)[number], string>
}

export function Markdown({ text, streaming }: { text: string; streaming?: boolean }) {
  const c = useColors()
  // The text size the person set (Settings › Text), from 16 points.
  const k = useTextScale()
  const style = useMemo<MarkdownStyle>(
    () => ({
      paragraph: { fontSize: 16 * k, lineHeight: 24 * k, color: c.foreground, marginBottom: 10 },
      h1: { fontSize: 22 * k, lineHeight: 28 * k, fontWeight: '700', color: c.foreground, marginTop: 6, marginBottom: 8 },
      h2: { fontSize: 19 * k, lineHeight: 26 * k, fontWeight: '700', color: c.foreground, marginTop: 6, marginBottom: 8 },
      h3: { fontSize: 17 * k, lineHeight: 24 * k, fontWeight: '600', color: c.foreground, marginTop: 4, marginBottom: 6 },
      list: { bulletColor: c['muted-foreground'], markerColor: c['muted-foreground'], gapWidth: 8, marginLeft: 4 },
      blockquote: { borderColor: c.border, borderWidth: 3, gapWidth: 10 },
      code: { fontFamily: MONO, fontSize: 14 * k, color: c.foreground, backgroundColor: c.secondary, borderColor: c.border },
      codeBlock: { fontFamily: MONO, fontSize: 13 * k, lineHeight: 19 * k, color: c.foreground, backgroundColor: c.secondary, borderColor: c.border, borderWidth: 1, borderRadius: 12, padding: 12 },
      link: { color: c.primary, underline: false },
      table: {
        borderColor: c.border,
        borderWidth: 1,
        borderRadius: 10,
        headerBackgroundColor: c.secondary,
        headerTextColor: c.foreground,
        cellPaddingHorizontal: 10,
        cellPaddingVertical: 7,
      },
      thematicBreak: { color: c.border },
    }),
    [c, k],
  )
  return (
    <EnrichedMarkdownText
      markdown={text}
      flavor="github"
      markdownStyle={style}
      selectable
      selectionColor={c.primary}
      streamingAnimation={streaming}
      allowTrailingMargin={false}
      onLinkPress={({ url }) => void WebBrowser.openBrowserAsync(url)}
    />
  )
}
