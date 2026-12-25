import MaterialIcons from '@expo/vector-icons/MaterialIcons'
import { type SFSymbol, SymbolView } from 'expo-symbols'
import { memo } from 'react'
import { Platform, View } from 'react-native'
import { useColors } from '@/lib/theme'

export interface IconProps {
  sf: SFSymbol
  md: React.ComponentProps<typeof MaterialIcons>['name']
  size?: number
  color?: string
  weight?: 'regular' | 'medium' | 'semibold'
}

const MD_SCALE = 1.2

export const Icon = memo(function Icon({ sf, md, size = 18, color = 'foreground', weight = 'regular' }: IconProps) {
  const colors = useColors()
  const tint = (colors as Record<string, string | undefined>)[color] ?? color
  if (Platform.OS === 'ios')
    return <SymbolView name={sf} size={size} tintColor={tint} weight={weight} resizeMode="scaleAspectFit" />
  const drawn = Math.round(size * MD_SCALE)
  return (
    <View style={{ width: size, height: size, alignItems: 'center', justifyContent: 'center' }}>
      <MaterialIcons
        name={md}
        size={drawn}
        color={tint}
        style={{ width: drawn, height: drawn, lineHeight: drawn, textAlign: 'center', includeFontPadding: false }}
      />
    </View>
  )
})
