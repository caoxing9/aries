// An icon: an SF Symbol on iOS, a Material Symbol on Android.

import MaterialIcons from '@expo/vector-icons/MaterialIcons'
import { type SFSymbol, SymbolView } from 'expo-symbols'
import { Platform } from 'react-native'
import { useCSSVariable } from 'uniwind'

export interface IconProps {
  sf: SFSymbol
  md: React.ComponentProps<typeof MaterialIcons>['name']
  size?: number
  /** A theme colour's name (`foreground`, `primary`…) or a colour. */
  color?: string
  weight?: 'regular' | 'medium' | 'semibold'
}

export function Icon({ sf, md, size = 18, color = 'foreground', weight = 'regular' }: IconProps) {
  const themed = useCSSVariable(`--color-${color}`)
  const tint = typeof themed === 'string' ? themed : color
  if (Platform.OS === 'ios')
    return <SymbolView name={sf} size={size} tintColor={tint} weight={weight} resizeMode="scaleAspectFit" />
  return <MaterialIcons name={md} size={size} color={tint} />
}
