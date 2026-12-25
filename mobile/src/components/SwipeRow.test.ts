import { describe, expect, it, vi } from 'vitest'

vi.mock('@/lib/haptics', () => ({
  ImpactFeedbackStyle: { Light: 'light', Medium: 'medium' },
  impactAsync: async () => {},
  selectionAsync: async () => {},
}))
vi.mock('react-native', () => ({
  Dimensions: { get: () => ({ width: 390 }) },
  Pressable: 'Pressable',
  Text: 'Text',
  View: 'View',
}))
vi.mock('react-native-gesture-handler/ReanimatedSwipeable', () => ({
  default: 'Swipeable',
  SwipeDirection: { LEFT: 'left', RIGHT: 'right' },
}))
vi.mock('react-native-reanimated', () => ({
  default: { View: 'AnimatedView' },
  useAnimatedReaction: () => {},
  useAnimatedStyle: () => ({}),
  useSharedValue: (v: number) => ({ value: v }),
  withSpring: (v: number) => v,
}))
vi.mock('react-native-worklets', () => ({
  scheduleOnRN: () => {},
}))
vi.mock('./Icon', () => ({ Icon: 'Icon' }))
vi.mock('./RowMenu', () => ({ RowMenu: 'RowMenu', rowLongPress: () => {} }))

const { longSwipeThreshold, nextArmedSide } = await import('./SwipeRow')

describe('SwipeRow arm state and threshold', () => {
  it('never lets an unarmed opposite side clobber the active armed side', () => {
    let armed = 0
    armed = nextArmedSide(armed, 1, true)
    expect(armed).toBe(1)

    armed = nextArmedSide(armed, -1, false)
    expect(armed).toBe(1)

    armed = nextArmedSide(armed, 1, false)
    expect(armed).toBe(0)

    armed = nextArmedSide(armed, -1, true)
    expect(armed).toBe(-1)

    armed = nextArmedSide(armed, 1, false)
    expect(armed).toBe(-1)
  })

  it('computes consistent long-swipe threshold from row width and action count', () => {
    expect(longSwipeThreshold(390, 1)).toBe(195)
    expect(longSwipeThreshold(300, 2)).toBe(204)
  })
})
