// Liquid Glass where iOS 26 has it, as Messages' field and buttons float
// over the conversation; elsewhere a card's fill with a hairline. And the
// fade at a screen's edge that the conversation scrolls out under.

import { GlassView, isLiquidGlassAvailable } from 'expo-glass-effect'
import { useId } from 'react'
import { Platform, type StyleProp, StyleSheet, View, type ViewStyle } from 'react-native'
import Svg, { Defs, LinearGradient, Rect, Stop } from 'react-native-svg'
import { useCSSVariable } from 'uniwind'
import { NativeEdgeBlur } from '../../modules/aries-edge-blur'

export const GLASS = Platform.OS === 'ios' && isLiquidGlassAvailable()

/** The native edge blur (modules/aries-edge-blur): iOS only. */
const EdgeBlur = Platform.OS === 'ios' ? NativeEdgeBlur() : null

export function Glass({
  style,
  interactive = false,
  children,
}: {
  style?: StyleProp<ViewStyle>
  interactive?: boolean
  children?: React.ReactNode
}) {
  const card = useCSSVariable('--color-card')
  const border = useCSSVariable('--color-border')
  if (GLASS)
    return (
      <GlassView isInteractive={interactive} style={style}>
        {children}
      </GlassView>
    )
  return (
    <View
      style={[
        {
          backgroundColor: typeof card === 'string' ? card : undefined,
          borderColor: typeof border === 'string' ? border : undefined,
          borderWidth: StyleSheet.hairlineWidth,
        },
        style,
      ]}
    >
      {children}
    </View>
  )
}

/**
 * What scrolls under the bar at `edge` softens out, as under Messages' bars:
 * a blur full at the edge (native, iOS), and over it the background from
 * clear to nearly solid. iOS's own soft scroll edge does not come to an
 * inverted list; on Android the fade alone.
 */
export function EdgeFade({
  edge,
  height,
  style,
}: {
  edge: 'top' | 'bottom'
  height: number
  style?: StyleProp<ViewStyle>
}) {
  // `useId`'s colons do not survive `url(#…)`.
  const id = `fade${useId().replace(/[^a-zA-Z0-9]/g, '')}`
  const background = useCSSVariable('--color-background')
  const color = typeof background === 'string' ? background : '#000'
  const solidAt = edge === 'top' ? 0 : 1
  return (
    <View pointerEvents="none" style={[{ position: 'absolute', left: 0, right: 0, height }, { [edge]: 0 }, style]}>
      {EdgeBlur && <EdgeBlur edge={edge} style={StyleSheet.absoluteFill} />}
      <Svg style={StyleSheet.absoluteFill} width="100%" height="100%">
        <Defs>
          <LinearGradient id={id} x1="0" y1="0" x2="0" y2="1">
            <Stop offset={0} stopColor={color} stopOpacity={solidAt === 0 ? 0.85 : 0} />
            <Stop offset={0.5} stopColor={color} stopOpacity={0.35} />
            <Stop offset={1} stopColor={color} stopOpacity={solidAt === 1 ? 0.85 : 0} />
          </LinearGradient>
        </Defs>
        <Rect width="100%" height="100%" fill={`url(#${id})`} />
      </Svg>
    </View>
  )
}
