import { requireNativeView } from 'expo'
import type { ViewProps } from 'react-native'

export interface EdgeBlurProps extends ViewProps {
  edge: 'top' | 'bottom'
}

export const NativeEdgeBlur = () => requireNativeView<EdgeBlurProps>('AriesEdgeBlur')
