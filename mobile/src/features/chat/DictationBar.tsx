// Dictation as a composer shows it (`dictation.ts`): the microphone in the
// pill; while one speaks, the pill is the recording (✕ to forget it, the
// voice as bars moving left, how long, ✓ to keep it), and what was said so
// far stands over it, the piece being said grey.

import { useEffect, useRef, useState } from 'react'
import { ActivityIndicator, Pressable, ScrollView, type ScrollViewInstance, Text, View } from 'react-native'
import { spaced } from '@aries/core/dictation'
import { Icon } from '@/components/Icon'
import { t } from '@/lib/i18n'
import { useColors } from '@/lib/theme'
import { canDictate, cancelDictation, finishDictation, startDictation, useDictation } from './dictation'

/** A bar and the gap after it. */
const STEP = 5
/** Under this it is a dot: the room, not the voice. */
const QUIET = 0.18
const TALLEST = 28

/** Whether composer `chatKey` is being dictated into. */
export const useDictating = (chatKey: string | undefined): boolean =>
  useDictation((s) => !!chatKey && s.key === chatKey)

/** What a composer's box held does (the keyboard down): dictates into `chatKey`. Nothing where the build has no microphone. */
export const hold = (chatKey: string): (() => void) | undefined =>
  canDictate ? () => void startDictation(chatKey) : undefined

/** The pill's microphone: starts dictating into composer `chatKey`. Nothing where the build has none. */
export function MicButton({ chatKey }: { chatKey: string }) {
  if (!canDictate) return null
  return (
    <Pressable
      onPress={() => void startDictation(chatKey)}
      accessibilityRole="button"
      accessibilityLabel={t('Dictate')}
      hitSlop={4}
      className="size-9 items-center justify-center rounded-full active:bg-accent"
    >
      <Icon sf="mic" md="mic-none" size={21} color="foreground" />
    </Pressable>
  )
}

/** The voice as it is heard: as many of the last twentieths of a second as fit, the latest at the right, the oldest fading. */
function Bars() {
  const levels = useDictation((s) => s.levels)
  const c = useColors()
  const [width, setWidth] = useState(0)
  const count = Math.max(0, Math.floor(width / STEP))
  const shown = levels.slice(-count)
  const blank = count - shown.length
  return (
    <View
      className="mx-2 flex-1 flex-row items-center justify-end overflow-hidden"
      style={{ height: TALLEST }}
      onLayout={(e) => setWidth(e.nativeEvent.layout.width)}
      accessibilityElementsHidden
      importantForAccessibility="no-hide-descendants"
    >
      {Array.from({ length: count }, (_, i) => {
        const level = i < blank ? 0 : shown[i - blank]
        const loud = level >= QUIET
        return (
          <View
            key={i}
            style={{
              width: 2,
              marginRight: STEP - 2,
              borderRadius: 1,
              height: loud ? Math.round(4 + (TALLEST - 4) * level) : 2,
              backgroundColor: loud ? c.foreground : c['muted-foreground'],
              opacity: Math.min(1, 0.3 + (i / Math.max(1, count)) * 1.6),
            }}
          />
        )
      })}
    </View>
  )
}

/** How long it has listened, as 0:07. */
function Elapsed() {
  const since = useDictation((s) => s.since)
  const [seconds, setSeconds] = useState(0)
  useEffect(() => {
    if (!since) return setSeconds(0)
    const tick = () => setSeconds(Math.floor((Date.now() - since) / 1000))
    tick()
    const timer = setInterval(tick, 250)
    return () => clearInterval(timer)
  }, [since])
  return (
    <Text className="mr-2.5 text-sm text-muted-foreground" style={{ fontVariant: ['tabular-nums'] }}>
      {Math.floor(seconds / 60)}:{String(seconds % 60).padStart(2, '0')}
    </Text>
  )
}

/** The pill while one dictates: ✕, the bars, how long, ✓. As tall as the pill on one line. */
export function DictationBar({ height }: { height: number }) {
  const phase = useDictation((s) => s.phase)
  return (
    <View className="flex-row items-center" style={{ height }}>
      <Pressable
        onPress={() => cancelDictation()}
        accessibilityRole="button"
        accessibilityLabel={t('Cancel')}
        hitSlop={6}
        className="ml-1.5 size-10 items-center justify-center rounded-full active:bg-accent"
      >
        <Icon sf="xmark" md="close" size={20} color="foreground" />
      </Pressable>
      <Bars />
      <Elapsed />
      <Pressable
        onPress={() => void finishDictation()}
        disabled={phase !== 'listening'}
        accessibilityRole="button"
        accessibilityLabel={phase === 'writing' ? t('Writing what you said…') : t('Done')}
        className={`mr-2 size-9 items-center justify-center rounded-full bg-primary ${phase === 'starting' ? 'opacity-40' : 'active:opacity-80'}`}
      >
        {phase === 'writing' ? (
          <ActivityIndicator size="small" color="#fff" />
        ) : (
          <Icon sf="checkmark" md="check" size={18} color="primary-foreground" weight="semibold" />
        )}
      </Pressable>
    </View>
  )
}

/**
 * What was said so far, over the pill: the piece being said grey, the latest
 * words kept in sight. It floats over the conversation from the pill's top
 * (its parent's), taking no room of its own: the conversation stays where it
 * is, and is touched through it.
 */
export function DictationWords() {
  const said = useDictation((s) => s.said)
  const partial = useDictation((s) => s.partial)
  const scroll = useRef<ScrollViewInstance>(null)
  if (!said && !partial) return null
  return (
    <View
      pointerEvents="none"
      className="absolute right-0 left-0 rounded-2xl border border-border bg-card shadow-sm"
      style={{ bottom: '100%', marginBottom: 8 }}
    >
      <ScrollView
        ref={scroll}
        style={{ maxHeight: 112 }}
        contentContainerClassName="px-3.5 py-2.5"
        showsVerticalScrollIndicator={false}
        onContentSizeChange={() => scroll.current?.scrollToEnd({ animated: false })}
      >
        <Text className="text-base text-foreground" style={{ lineHeight: 22 }}>
          {said}
          {!!partial && <Text className="text-muted-foreground italic">{spaced(said.slice(-1), partial)}</Text>}
        </Text>
      </ScrollView>
    </View>
  )
}
