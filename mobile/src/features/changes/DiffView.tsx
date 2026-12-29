import { LegendList } from '@legendapp/list/react-native'
import { memo, useCallback, useMemo } from 'react'
import {
  Platform,
  ScrollView,
  StyleSheet,
  Text,
  type TextStyle,
  useWindowDimensions,
  View,
  type ViewStyle,
} from 'react-native'
import { t, tf, useZh } from '@/lib/i18n'
import { type ThemeColors, useColors } from '@/lib/theme'
import {
  badgeOf,
  clampDiffWidth,
  type DiffFile,
  type DiffRow,
  MAX_DIFF_LINE_CHARS,
  unifiedFilesRows,
} from '@aries/core/diffRows'

export const MONO = Platform.OS === 'ios' ? 'Menlo' : 'monospace'
const SIZE = 12
const LINE = 18
const HUNK_LINE = LINE + 8
const NARROW = 7.25
const WIDE = 12.5

function widthOf(s: string): number {
  let w = 0
  const n = Math.min(s.length, MAX_DIFF_LINE_CHARS)
  for (let i = 0; i < n; i++) w += s.charCodeAt(i) >= 0x1100 ? WIDE : NARROW
  return w
}

export function alpha(hex: string, a: number): string {
  if (!/^#[0-9a-f]{6}$/i.test(hex)) return hex
  return (
    hex +
    Math.round(a * 255)
      .toString(16)
      .padStart(2, '0')
  )
}

interface DiffStyles {
  fileRow: ViewStyle
  fileBadgeAdd: TextStyle
  fileBadgeDel: TextStyle
  fileBadgeMod: TextStyle
  filePath: TextStyle
  fileAdd: TextStyle
  fileDel: TextStyle
  hunkRow: ViewStyle
  hunkGutter: TextStyle
  hunkLabel: TextStyle
  noteRow: ViewStyle
  lineRow: ViewStyle
  lineRowAdd: ViewStyle
  lineRowDel: ViewStyle
  lineNum: TextStyle
  signAdd: TextStyle
  signDel: TextStyle
  signCtx: TextStyle
  lineText: TextStyle
}

function createDiffStyles(c: ThemeColors, gutter: number, full: number, screen: number): DiffStyles {
  const addTint = alpha(c.success, 0.14)
  const removeTint = alpha(c.destructive, 0.14)
  const hunkTint = alpha(c.primary, 0.07)
  const baseSign: TextStyle = {
    width: 16,
    fontFamily: MONO,
    fontSize: SIZE,
    lineHeight: LINE,
    textAlign: 'center',
  }
  return StyleSheet.create({
    fileRow: { width: full },
    fileBadgeAdd: { fontFamily: MONO, fontSize: 12, fontWeight: '600', color: c.success },
    fileBadgeDel: { fontFamily: MONO, fontSize: 12, fontWeight: '600', color: c.destructive },
    fileBadgeMod: { fontFamily: MONO, fontSize: 12, fontWeight: '600', color: c.warning },
    filePath: { maxWidth: Math.max(80, screen - 140) },
    fileAdd: { fontFamily: MONO, fontSize: 12, color: c.success },
    fileDel: { fontFamily: MONO, fontSize: 12, color: c.destructive },
    hunkRow: { width: full, backgroundColor: hunkTint },
    hunkGutter: {
      width: gutter * 2 + 16,
      fontFamily: MONO,
      fontSize: 11,
      lineHeight: LINE,
      color: c.faint,
      textAlign: 'center',
    },
    hunkLabel: { fontFamily: MONO, fontSize: SIZE, lineHeight: LINE, color: c['muted-foreground'] },
    noteRow: { width: screen },
    lineRow: { width: full },
    lineRowAdd: { width: full, backgroundColor: addTint },
    lineRowDel: { width: full, backgroundColor: removeTint },
    lineNum: {
      width: gutter,
      fontFamily: MONO,
      fontSize: 11,
      lineHeight: LINE,
      color: c.faint,
      textAlign: 'right',
    },
    signAdd: { ...baseSign, color: c.success },
    signDel: { ...baseSign, color: c.destructive },
    signCtx: { ...baseSign, color: c.faint },
    lineText: {
      fontFamily: MONO,
      fontSize: SIZE,
      lineHeight: LINE,
      color: c.foreground,
      paddingRight: 24,
    },
  })
}

const DiffRowItem = memo(function DiffRowItem({ item, styles }: { item: DiffRow; styles: DiffStyles }) {
  switch (item.type) {
    case 'file': {
      const badge = badgeOf(item.file)
      const badgeStyle = badge === 'A' ? styles.fileBadgeAdd : badge === 'D' ? styles.fileBadgeDel : styles.fileBadgeMod
      return (
        <View
          className="flex-row items-center gap-2 border-y border-border bg-secondary px-4 py-2"
          style={styles.fileRow}
        >
          <Text style={badgeStyle}>{badge}</Text>
          <Text className="text-sm font-medium text-foreground" numberOfLines={1} style={styles.filePath}>
            {item.file.path}
          </Text>
          <Text style={styles.fileAdd}>+{item.file.additions}</Text>
          <Text style={styles.fileDel}>−{item.file.deletions}</Text>
        </View>
      )
    }
    case 'hunk':
      return (
        <View style={styles.hunkRow} className="flex-row py-1">
          <Text style={styles.hunkGutter}>{item.hidden > 0 ? '⋯' : ''}</Text>
          <Text style={styles.hunkLabel} numberOfLines={1}>
            {item.label}
          </Text>
        </View>
      )
    case 'note':
      return (
        <View style={styles.noteRow} className="px-4 py-3">
          <Text className="text-sm text-muted-foreground">{item.text}</Text>
        </View>
      )
    case 'line': {
      const add = item.kind === 'add'
      const remove = item.kind === 'remove'
      return (
        <View className="flex-row" style={add ? styles.lineRowAdd : remove ? styles.lineRowDel : styles.lineRow}>
          <Text style={styles.lineNum}>{item.oldLine ?? ''}</Text>
          <Text style={styles.lineNum}>{item.newLine ?? ''}</Text>
          <Text style={add ? styles.signAdd : remove ? styles.signDel : styles.signCtx}>
            {add ? '+' : remove ? '−' : ' '}
          </Text>
          <Text selectable numberOfLines={1} style={styles.lineText}>
            {item.content || ' '}
          </Text>
        </View>
      )
    }
  }
})

const diffKey = (r: DiffRow) => r.key
const diffType = (r: DiffRow) => r.type
const fixedSizeUnscaled = (_item: DiffRow, _index: number, type: string | undefined): number | undefined => {
  if (type === 'line') return LINE
  if (type === 'hunk') return HUNK_LINE
  return undefined
}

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
  const scale = Platform.OS === 'android' ? Math.max(1, fontScale) : 1
  const binary = t('Binary file')
  const tooLarge = t('This diff is too large to show')
  const rows = useMemo(() => unifiedFilesRows(files, heads, { binary, tooLarge }), [files, heads, binary, tooLarge])
  const { gutter, width } = useMemo(() => {
    let last = 0
    let widest = 0
    for (const r of rows) {
      if (r.type !== 'line') continue
      last = Math.max(last, r.oldLine ?? 0, r.newLine ?? 0)
      widest = Math.max(widest, widthOf(r.content))
    }
    const digits = Math.max(2, String(last).length)
    const column = digits * NARROW * scale + 10
    return { gutter: column, width: Math.ceil(column * 2 + 16 + widest * scale + 24) }
  }, [rows, scale])
  const full = clampDiffWidth(width, screen)
  const styles = useMemo(() => createDiffStyles(c, gutter, full, screen), [c, gutter, full, screen])
  const listHeader = useMemo(
    () => (header ? <View style={{ width: screen }}>{header}</View> : undefined),
    [header, screen],
  )

  const render = useCallback(({ item }: { item: DiffRow }) => <DiffRowItem item={item} styles={styles} />, [styles])

  return (
    <ScrollView horizontal bounces={false} directionalLockEnabled showsHorizontalScrollIndicator className="flex-1">
      <View style={{ width: full }} className="flex-1">
        <LegendList
          data={rows}
          keyExtractor={diffKey}
          renderItem={render}
          extraData={styles}
          ListHeaderComponent={listHeader}
          getItemType={diffType}
          getFixedItemSize={fontScale <= 1 ? fixedSizeUnscaled : undefined}
          estimatedItemSize={LINE}
          recycleItems
          contentInsetAdjustmentBehavior="automatic"
          contentContainerStyle={{ paddingBottom: 48 }}
        />
      </View>
    </ScrollView>
  )
}

export function summaryOf(count: number, additions: number, deletions: number): string {
  return `${count === 1 ? t('1 file') : tf('{} files', count)} · +${additions} −${deletions}`
}
