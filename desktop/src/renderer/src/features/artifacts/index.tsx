// The explorer's Artifacts page: what the open conversation, or its
// project, made (`agent.artifacts.request`).

import { Layers } from 'lucide-react'
import { registerPanel } from '@/lib/registry'
import { ArtifactsPanel } from './ArtifactsPanel'
import { ARTIFACTS_PANEL } from './store'

registerPanel({
  id: ARTIFACTS_PANEL,
  label: 'Artifacts',
  icon: <Layers className="size-4" />,
  placement: 'right',
  order: 5,
  component: ArtifactsPanel,
})
