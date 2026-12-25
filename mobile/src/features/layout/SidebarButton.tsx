import { Pressable } from 'react-native'
import { Icon } from '@/components/Icon'
import { t } from '@/lib/i18n'
import { useColors } from '@/lib/theme'
import { toggleSidebar, useLayout, useSidebar } from '@/lib/useLayout'

export function SidebarButton() {
  const { mode, atFold } = useLayout()
  const hidden = useSidebar((s) => s.hidden)
  const c = useColors()
  if (mode === 'phone' || (mode === 'split' && atFold)) return null
  return (
    <Pressable
      onPress={() => toggleSidebar(mode)}
      hitSlop={6}
      android_ripple={{ color: c.accent, borderless: true, radius: 20 }}
      accessibilityRole="button"
      accessibilityLabel={mode === 'split' && !hidden ? t('Hide sidebar') : t('Show conversations')}
      className="size-9 items-center justify-center"
    >
      <Icon sf="sidebar.left" md="view-sidebar" size={19} color="primary" />
    </Pressable>
  )
}
