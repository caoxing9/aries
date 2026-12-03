// A reply's Markdown, drawn natively (headings, lists, code with its
// colours, tables, links), in the theme's colours; selectable, and
// streamed in as it is written.

import { router } from 'expo-router'
import * as WebBrowser from 'expo-web-browser'
import { useMemo } from 'react'
import { EnrichedMarkdownText, type MarkdownStyle, type TextContextMenuItem } from 'react-native-enriched-markdown'
import { useCSSVariable, useUniwind } from 'uniwind'
import { parsePullRequestUrl, shortPullRequestLabel, splitPullRequestLinks } from '@aries/core/github'
import { useTextScale } from '@/features/settings/store'
import { t } from '@/lib/i18n'

const MONO = 'Menlo'

// A bare URL right after Chinese punctuation (`PR：https://…`, `（https://…`): Markdown links one only after a
// space or `([{`, so the text's own are found too. ASCII only (it ends where Chinese starts), and not ending in
// the sentence's punctuation.
const BARE_URL = /https?:\/\/[A-Za-z0-9_.~:/?#@!$&*+,;=%-]+[A-Za-z0-9_~/#=&%-]/

// A pull request's link, as on the Mac: a chip with its repository and number (`aries#244`), its page here.
const PULL_REQUEST = '^https?://(www\\.)?github\\.com/[^/]+/[^/]+/pull/\\d+'

/** Each pull request the text names by its bare URL: the chip's words (a link with words of its own keeps them). */
function pullRequestChips(text: string): Record<string, { label: string }> {
  const chips: Record<string, { label: string }> = {}
  let before = ''
  for (const part of splitPullRequestLinks(text)) {
    if (!('pr' in part)) {
      before = part.text
      continue
    }
    const { pr } = part
    if (before.endsWith('](')) continue
    const tab = pr.tab === 'code' ? ` · ${t('Code')}` : pr.tab === 'checks' ? ` · ${t('Checks')}` : ''
    chips[pr.url] = { label: `${shortPullRequestLabel(pr.repo, pr.number)}${tab}` }
  }
  return chips
}

// Code's colours on the theme's own code background: GitHub's, light and dark (the library's are for a dark
// block only, and fade to nothing on a light one).
const SYNTAX_DARK = {
  keyword: '#FF7B72',
  string: '#A5D6FF',
  number: '#79C0FF',
  constant: '#79C0FF',
  comment: '#8B949E',
  function: '#D2A8FF',
  type: '#FFA657',
  property: '#79C0FF',
  tag: '#7EE787',
  attribute: '#79C0FF',
}
const SYNTAX_LIGHT = {
  keyword: '#CF222E',
  string: '#0A3069',
  number: '#0550AE',
  constant: '#0550AE',
  comment: '#6E7781',
  function: '#8250DF',
  type: '#953800',
  property: '#0550AE',
  tag: '#116329',
  attribute: '#0550AE',
}

function useColors() {
  const names = ['foreground', 'muted-foreground', 'faint', 'primary', 'secondary', 'border', 'background'] as const
  const values = useCSSVariable(names.map((n) => `--color-${n}`))
  const key = values.join('|')
  // A new array each render: the same colours, the same object (or every reply's style is made again).
  // eslint-disable-next-line react-hooks/exhaustive-deps
  return useMemo(
    () =>
      Object.fromEntries(names.map((n, i) => [n, String(values[i] ?? '')])) as Record<(typeof names)[number], string>,
    [key],
  )
}

/** `menu`: items of ours in the system's selection menu, after its own (Copy, Look Up…). */
export function Markdown({
  text,
  streaming,
  menu,
  agentId,
}: {
  text: string
  streaming?: boolean
  menu?: TextContextMenuItem[]
  /** Active conversation id so GitHub PR links carry context back to this chat. */
  agentId?: string
}) {
  const c = useColors()
  const dark = useUniwind().theme === 'dark'
  // The text size the person set (Settings › Text), from 16 points.
  const k = useTextScale()
  // Every block that draws text gets the theme's colours: what is left out falls back to the library's light
  // theme (#1F2937 text, white table rows), unreadable in the dark.
  const chips = useMemo(() => pullRequestChips(text), [text])
  const style = useMemo<MarkdownStyle>(() => {
    const body = { fontSize: 16 * k, lineHeight: 24 * k, color: c.foreground }
    const heading = (size: number, line: number, weight: '700' | '600', top: number, bottom: number) => ({
      fontSize: size * k,
      lineHeight: line * k,
      fontWeight: weight,
      color: c.foreground,
      marginTop: top,
      marginBottom: bottom,
    })
    return {
      paragraph: { ...body, marginBottom: 10 },
      h1: heading(22, 28, '700', 6, 8),
      h2: heading(19, 26, '700', 6, 8),
      h3: heading(17, 24, '600', 4, 6),
      h4: heading(16, 23, '600', 4, 6),
      h5: heading(15, 22, '600', 4, 4),
      h6: { ...heading(14, 20, '600', 4, 4), color: c['muted-foreground'] },
      list: {
        ...body,
        bulletColor: c['muted-foreground'],
        markerColor: c['muted-foreground'],
        gapWidth: 8,
        marginLeft: 4,
        marginBottom: 10,
      },
      blockquote: {
        ...body,
        color: c['muted-foreground'],
        borderColor: c.border,
        borderWidth: 3,
        gapWidth: 10,
        backgroundColor: 'transparent',
        marginBottom: 10,
      },
      code: {
        fontFamily: MONO,
        fontSize: 14 * k,
        color: c.foreground,
        backgroundColor: c.secondary,
        borderColor: c.border,
      },
      codeBlock: {
        fontFamily: MONO,
        fontSize: 13 * k,
        lineHeight: 19 * k,
        color: c.foreground,
        backgroundColor: c.secondary,
        borderColor: c.border,
        borderWidth: 1,
        borderRadius: 12,
        padding: 12,
        syntaxColors: dark ? SYNTAX_DARK : SYNTAX_LIGHT,
      },
      link: { color: c.primary, underline: false },
      linkVariants: {
        [PULL_REQUEST]: {
          color: c.foreground,
          backgroundColor: c.secondary,
          pill: { borderRadius: 6, paddingHorizontal: 6, paddingVertical: 1, maxWidth: 240 },
        },
      },
      strikethrough: { color: c.faint },
      underline: { color: c.foreground },
      table: {
        fontSize: 15 * k,
        lineHeight: 21 * k,
        color: c.foreground,
        borderColor: c.border,
        borderWidth: 1,
        borderRadius: 10,
        headerBackgroundColor: c.secondary,
        headerTextColor: c.foreground,
        rowEvenBackgroundColor: c.background,
        rowOddBackgroundColor: c.background,
        cellPaddingHorizontal: 10,
        cellPaddingVertical: 7,
      },
      taskList: {
        checkedColor: c.primary,
        borderColor: c['muted-foreground'],
        checkmarkColor: '#ffffff',
        checkedTextColor: c['muted-foreground'],
      },
      math: { color: c.foreground, backgroundColor: c.secondary },
      inlineMath: { color: c.foreground },
      thematicBreak: { color: c.border },
    }
  }, [c, k, dark])
  return (
    <EnrichedMarkdownText
      markdown={text}
      flavor="github"
      linkRecognition={{ text: BARE_URL }}
      linkPillContent={chips}
      markdownStyle={style}
      selectable
      contextMenuItems={menu}
      selectionColor={c.primary}
      streamingAnimation={streaming}
      allowTrailingMargin={false}
      onLinkPress={({ url }) => {
        const pr = parsePullRequestUrl(url)
        if (pr) {
          router.push({
            pathname: '/pr',
            params: {
              repo: pr.repo,
              number: String(pr.number),
              ...(pr.tab ? { tab: pr.tab } : {}),
              url: pr.url,
              ...(agentId ? { agentId } : {}),
            },
          })
          return
        }
        void WebBrowser.openBrowserAsync(url)
      }}
    />
  )
}
