// The header's way to the sidebar on a wide window, at its left where a
// phone has Back: shows the sidebar put away, opens the floating one. On a
// phone, nothing.

import { Pressable } from 'react-native'
import { Icon } from '@/components/Icon'
import { t } from '@/lib/i18n'
import { useColors } from '@/lib/theme'
import { toggleSidebar, useLayout, useSidebar } from '@/lib/useLayout'

export function SidebarButton() {
  const { mode, atFold } = useLayout()
  const hidden = useSidebar((s) => s.hidden)
  const c = useColors()
  // At a fold the sidebar cannot be put away: no button.
  if (mode === 'phone' || (mode === 'split' && atFold)) return null
  return (
    <Pressable
      onPress={() => toggleSidebar(mode)}
      hitSlop={6}
      // A press shows on Android as its bar's buttons do, a ripple round the icon (iOS ignores this).
      android_ripple={{ color: c.accent, borderless: true, radius: 20 }}
      accessibilityRole="button"
      accessibilityLabel={mode === 'split' && !hidden ? t('Hide sidebar') : t('Show conversations')}
      className="size-9 items-center justify-center"
    >
      <Icon sf="sidebar.left" md="view-sidebar" size={19} color="primary" />
    </Pressable>
  )
}
