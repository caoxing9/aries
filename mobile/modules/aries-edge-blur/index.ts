// A screen edge's blur, native (iOS): full at the edge, gone at its other
// side, as Messages' conversation softens out under its floating bars.

import { requireNativeView } from 'expo'
import type { ViewProps } from 'react-native'

export interface EdgeBlurProps extends ViewProps {
  /** Where the blur is full. */
  edge: 'top' | 'bottom'
}

/** iOS only: the module has no Android side. */
export const NativeEdgeBlur = () => requireNativeView<EdgeBlurProps>('AriesEdgeBlur')
