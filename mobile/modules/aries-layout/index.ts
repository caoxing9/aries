import { requireNativeView, requireOptionalNativeModule } from 'expo'
import type { NativeSyntheticEvent, ViewProps } from 'react-native'
import type { LayoutMetrics } from '@/lib/layout'

export interface LayoutMetricsViewProps extends ViewProps {
  onMetricsChange?: (e: NativeSyntheticEvent<LayoutMetrics>) => void
}

export function nativeLayoutMetricsView() {
  try {
    if (!requireOptionalNativeModule('AriesLayout')) return null
    return requireNativeView<LayoutMetricsViewProps>('AriesLayout')
  } catch {
    return null
  }
}
