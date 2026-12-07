// An icon: an SF Symbol on iOS, a Material Symbol on Android.

import MaterialIcons from '@expo/vector-icons/MaterialIcons'
import { type SFSymbol, SymbolView } from 'expo-symbols'
import { Platform, View } from 'react-native'
import { useCSSVariable } from 'uniwind'

export interface IconProps {
  sf: SFSymbol
  md: React.ComponentProps<typeof MaterialIcons>['name']
  size?: number
  /** A theme colour's name (`foreground`, `primary`…) or a colour. */
  color?: string
  weight?: 'regular' | 'medium' | 'semibold'
}

/**
 * A Material glyph sits inside a 2-unit margin of its 24-unit square, where an SF Symbol is scaled to
 * fill its frame: drawn a fifth larger in a box of `size`, it looks as big as the symbol and takes the
 * same room.
 */
const MD_SCALE = 1.2

export function Icon({ sf, md, size = 18, color = 'foreground', weight = 'regular' }: IconProps) {
  const themed = useCSSVariable(`--color-${color}`)
  const tint = typeof themed === 'string' ? themed : color
  if (Platform.OS === 'ios')
    return <SymbolView name={sf} size={size} tintColor={tint} weight={weight} resizeMode="scaleAspectFit" />
  const drawn = Math.round(size * MD_SCALE)
  return (
    <View style={{ width: size, height: size, alignItems: 'center', justifyContent: 'center' }}>
      {/* Its own width and height, so it is laid out whole and centred over the box rather than squeezed into it. */}
      <MaterialIcons
        name={md}
        size={drawn}
        color={tint}
        style={{ width: drawn, height: drawn, lineHeight: drawn, textAlign: 'center', includeFontPadding: false }}
      />
    </View>
  )
}
