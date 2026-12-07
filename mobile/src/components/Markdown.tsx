// A reply's Markdown, drawn natively (headings, lists, code with its
// colours, tables, links), in the theme's colours; selectable, and
// streamed in as it is written.

import { router } from 'expo-router'
import * as WebBrowser from 'expo-web-browser'
import { memo, useCallback, useMemo } from 'react'
import { Platform } from 'react-native'
import { EnrichedMarkdownText, type MarkdownStyle, type TextContextMenuItem } from 'react-native-enriched-markdown'
import { useCSSVariable, useUniwind } from 'uniwind'
import { parsePullRequestUrl, shortPullRequestLabel, splitPullRequestLinks } from '@aries/core/github'
import { useTextScale } from '@/features/settings/store'
import { t } from '@/lib/i18n'

// Code's face: iOS's Menlo; Android has no font of that name (it would fall back to the body's sans), its
// system monospace instead.
const MONO = Platform.OS === 'ios' ? 'Menlo' : 'monospace'

// A bare URL right after Chinese punctuation (`PR：https://…`, `（https://…`): Markdown links one only after a
// space or `([{`, so the text's own are found too. ASCII only (it ends where Chinese starts), and not ending in
// the sentence's punctuation.
const BARE_URL = /https?:\/\/[A-Za-z0-9_.~:/?#@!$&*+,;=%-]+[A-Za-z0-9_~/#=&%-]/
const LINK_RECOGNITION = { text: BARE_URL }
const COLOR_NAMES = ['foreground', 'muted-foreground', 'faint', 'primary', 'secondary', 'border', 'background'] as const
const COLOR_VARS = COLOR_NAMES.map((n) => `--color-${n}`)

// A pull request's link, as on the Mac: a chip with its repository and number (`aries#244`), its page here.
const PULL_REQUEST = '^https?://(www\\.)?github\\.com/[^/]+/[^/]+/pull/\\d+'

/** No pull request named: one shared object, so a streamed reply's `linkPillContent` is not a new prop each chunk. */
const EMPTY_CHIPS: Record<string, { label: string }> = {}

const GITHUB_HOST_RE = /github\.com\//i

/** Each pull request the text names by its bare URL: the chip's words (a link with words of its own keeps them). */
function pullRequestChips(text: string): Record<string, { label: string }> {
  if (!GITHUB_HOST_RE.test(text)) return EMPTY_CHIPS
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
  const values = useCSSVariable(COLOR_VARS)
  const key = values.map((v) => String(v ?? '')).join('|')
  // A new array each render: the same colours, the same object (or every reply's style is made again).
  return useMemo(() => {
    const parts = key.split('|')
    return Object.fromEntries(COLOR_NAMES.map((n, i) => [n, parts[i] ?? ''])) as Record<
      (typeof COLOR_NAMES)[number],
      string
    >
  }, [key])
}

/** `menu`: items of ours in the system's selection menu, after its own (Copy, Look Up…). */
export const Markdown = memo(function Markdown({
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
  const handleLinkPress = useCallback(
    ({ url }: { url: string }) => {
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
    },
    [agentId],
  )
  return (
    <EnrichedMarkdownText
      markdown={text}
      flavor="github"
      linkRecognition={LINK_RECOGNITION}
      linkPillContent={chips}
      markdownStyle={style}
      selectable
      contextMenuItems={menu}
      selectionColor={c.primary}
      streamingAnimation={streaming}
      allowTrailingMargin={false}
      onLinkPress={handleLinkPress}
    />
  )
})
