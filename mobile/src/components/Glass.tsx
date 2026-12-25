import { GlassView, isLiquidGlassAvailable } from 'expo-glass-effect'
import { memo, useId } from 'react'
import { Platform, type StyleProp, StyleSheet, View, type ViewStyle } from 'react-native'
import Svg, { Defs, LinearGradient, Rect, Stop } from 'react-native-svg'
import { useColors } from '@/lib/theme'
import { NativeEdgeBlur } from '../../modules/aries-edge-blur'

export const GLASS = Platform.OS === 'ios' && isLiquidGlassAvailable()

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
  const c = useColors()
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
          backgroundColor: c.card,
          borderColor: c.border,
          borderWidth: StyleSheet.hairlineWidth,
        },
        style,
      ]}
    >
      {children}
    </View>
  )
}

export const EdgeFade = memo(function EdgeFade({
  edge,
  height,
  style,
}: {
  edge: 'top' | 'bottom'
  height: number
  style?: StyleProp<ViewStyle>
}) {
  const id = `fade${useId().replace(/[^a-zA-Z0-9]/g, '')}`
  const color = useColors().background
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
})
