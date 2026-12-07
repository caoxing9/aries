// A unified diff to read: each hunk's head, then its lines with their old
// and new numbers, the added ones tinted green and the removed ones red, in
// monospace. Long lines are not wrapped: the whole diff scrolls sideways.

import { LegendList } from '@legendapp/list/react-native'
import { memo, useCallback, useMemo } from 'react'
import { Platform, ScrollView, Text, useWindowDimensions, View } from 'react-native'
import { useCSSVariable } from 'uniwind'
import { t, tf, useZh } from '@/lib/i18n'
import { badgeOf, type DiffFile, type DiffRow, unifiedRows } from './diff'

export const MONO = Platform.OS === 'ios' ? 'Menlo' : 'monospace'
const SIZE = 12
const LINE = 18
/** Menlo at 12 pt (Android's monospace is as wide): a Latin character's width, and a wide (CJK) one's. */
const NARROW = 7.25
const WIDE = 12.5
/** Past this many characters a line's width is not measured further. */
const MAX_CHARS = 2000

const COLOR_NAMES = [
  'success',
  'destructive',
  'warning',
  'muted-foreground',
  'faint',
  'foreground',
  'secondary',
  'primary',
] as const
const COLOR_VARS = COLOR_NAMES.map((n) => `--color-${n}`)

type DiffPalette = Record<(typeof COLOR_NAMES)[number], string> & {
  addTint: string
  removeTint: string
  hunkTint: string
}

const expand = (s: string): string => s.replace(/\t/g, '    ')

function widthOf(s: string): number {
  let w = 0
  const n = Math.min(s.length, MAX_CHARS)
  for (let i = 0; i < n; i++) w += s.charCodeAt(i) >= 0x1100 ? WIDE : NARROW
  return w
}

function useColors(): DiffPalette {
  const values = useCSSVariable(COLOR_VARS)
  const key = values.map((v) => String(v ?? '#888888')).join('|')
  return useMemo(() => {
    const parts = key.split('|')
    const base = Object.fromEntries(COLOR_NAMES.map((n, i) => [n, parts[i] || '#888888'])) as Record<
      (typeof COLOR_NAMES)[number],
      string
    >
    return {
      ...base,
      addTint: alpha(base.success, 0.14),
      removeTint: alpha(base.destructive, 0.14),
      hunkTint: alpha(base.primary, 0.07),
    }
  }, [key])
}

/** A 6-digit hex colour with an alpha (`0`–`1`) after it. */
export function alpha(hex: string, a: number): string {
  if (!/^#[0-9a-f]{6}$/i.test(hex)) return hex
  return (
    hex +
    Math.round(a * 255)
      .toString(16)
      .padStart(2, '0')
  )
}

const DiffRowItem = memo(function DiffRowItem({
  item,
  c,
  gutter,
  full,
  screen,
}: {
  item: DiffRow
  c: DiffPalette
  gutter: number
  full: number
  screen: number
}) {
  switch (item.type) {
    case 'file': {
      const badge = badgeOf(item.file)
      const tone = badge === 'A' ? c.success : badge === 'D' ? c.destructive : c.warning
      return (
        <View
          className="flex-row items-center gap-2 border-y border-border bg-secondary px-4 py-2"
          style={{ width: full }}
        >
          <Text style={{ fontFamily: MONO, fontSize: 12, fontWeight: '600', color: tone }}>{badge}</Text>
          <Text className="text-sm font-medium text-foreground" numberOfLines={1} style={{ maxWidth: screen - 140 }}>
            {item.file.path}
          </Text>
          <Text style={{ fontFamily: MONO, fontSize: 12, color: c.success }}>+{item.file.additions}</Text>
          <Text style={{ fontFamily: MONO, fontSize: 12, color: c.destructive }}>−{item.file.deletions}</Text>
        </View>
      )
    }
    case 'hunk':
      return (
        <View style={{ width: full, backgroundColor: c.hunkTint }} className="flex-row py-1">
          <Text
            style={{
              width: gutter * 2 + 16,
              fontFamily: MONO,
              fontSize: 11,
              lineHeight: LINE,
              color: c.faint,
              textAlign: 'center',
            }}
          >
            {item.hidden > 0 ? '⋯' : ''}
          </Text>
          <Text style={{ fontFamily: MONO, fontSize: SIZE, lineHeight: LINE, color: c['muted-foreground'] }}>
            {item.label}
          </Text>
        </View>
      )
    case 'note':
      return (
        <View style={{ width: screen }} className="px-4 py-3">
          <Text className="text-sm text-muted-foreground">{item.text}</Text>
        </View>
      )
    case 'line': {
      const add = item.kind === 'add'
      const remove = item.kind === 'remove'
      const tint = add ? c.addTint : remove ? c.removeTint : undefined
      const number = {
        width: gutter,
        fontFamily: MONO,
        fontSize: 11,
        lineHeight: LINE,
        color: c.faint,
        textAlign: 'right' as const,
      }
      return (
        <View className="flex-row" style={{ width: full, backgroundColor: tint }}>
          <Text style={number}>{item.oldLine ?? ''}</Text>
          <Text style={number}>{item.newLine ?? ''}</Text>
          <Text
            style={{
              width: 16,
              fontFamily: MONO,
              fontSize: SIZE,
              lineHeight: LINE,
              textAlign: 'center',
              color: add ? c.success : remove ? c.destructive : c.faint,
            }}
          >
            {add ? '+' : remove ? '−' : ' '}
          </Text>
          <Text
            selectable
            style={{ fontFamily: MONO, fontSize: SIZE, lineHeight: LINE, color: c.foreground, paddingRight: 24 }}
          >
            {expand(item.content) || ' '}
          </Text>
        </View>
      )
    }
  }
})

const diffKey = (r: DiffRow) => r.key
const diffType = (r: DiffRow) => r.type

export function DiffView({
  files,
  heads = false,
  header,
}: {
  files: DiffFile[]
  heads?: boolean
  header?: React.ReactElement
}) {
  useZh()
  const c = useColors()
  const { width: screen, fontScale } = useWindowDimensions()
  // Android grows text with its font size setting (many phones ship above 100%), and a line measured at the
  // plain size would then wrap inside its row: measure at the size drawn.
  const scale = Platform.OS === 'android' ? Math.max(1, fontScale) : 1
  const binary = t('Binary file')
  const tooLarge = t('This diff is too large to show')
  const rows = useMemo(() => unifiedRows(files, heads, { binary, tooLarge }), [files, heads, binary, tooLarge])
  const { gutter, width } = useMemo(() => {
    let last = 0
    let widest = 0
    for (const r of rows) {
      if (r.type !== 'line') continue
      last = Math.max(last, r.oldLine ?? 0, r.newLine ?? 0)
      widest = Math.max(widest, widthOf(expand(r.content)))
    }
    const digits = Math.max(2, String(last).length)
    const column = digits * NARROW * scale + 10
    return { gutter: column, width: Math.ceil(column * 2 + 16 + widest * scale + 24) }
  }, [rows, scale])
  const full = Math.max(screen, width)

  const render = useCallback(
    ({ item }: { item: DiffRow }) => <DiffRowItem item={item} c={c} gutter={gutter} full={full} screen={screen} />,
    [c, gutter, full, screen],
  )

  return (
    <ScrollView horizontal bounces={false} directionalLockEnabled showsHorizontalScrollIndicator className="flex-1">
      <View style={{ width: full }} className="flex-1">
        <LegendList
          data={rows}
          keyExtractor={diffKey}
          renderItem={render}
          extraData={render}
          ListHeaderComponent={header ? <View style={{ width: screen }}>{header}</View> : undefined}
          getItemType={diffType}
          estimatedItemSize={LINE}
          recycleItems
          contentInsetAdjustmentBehavior="automatic"
          contentContainerStyle={{ paddingBottom: 48 }}
        />
      </View>
    </ScrollView>
  )
}

/** "3 files · +12 −4" */
export function summaryOf(count: number, additions: number, deletions: number): string {
  return `${count === 1 ? t('1 file') : tf('{} files', count)} · +${additions} −${deletions}`
}
