// The window's shape as UIKit has it (iOS): an iPhone Duo's hinge, its fold
// and its vertical bar, which safe-area insets cannot say. See
// `ios/AriesLayoutMetricsView.swift`.

import { requireNativeView, requireOptionalNativeModule } from 'expo'
import type { NativeSyntheticEvent, ViewProps } from 'react-native'
import type { LayoutMetrics } from '@/lib/layout'

export interface LayoutMetricsViewProps extends ViewProps {
  onMetricsChange?: (e: NativeSyntheticEvent<LayoutMetrics>) => void
}

/** The observer view, or null where the module is not built in (Android, an older binary under an update). */
export function nativeLayoutMetricsView() {
  try {
    if (!requireOptionalNativeModule('AriesLayout')) return null
    return requireNativeView<LayoutMetricsViewProps>('AriesLayout')
  } catch {
    return null
  }
}
