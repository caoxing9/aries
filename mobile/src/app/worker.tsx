// Supervised worker detail route (`/worker?parentId=...&workerId=...`).

import { useLocalSearchParams } from 'expo-router'
import { WorkerScreen } from '@/features/orchestration/WorkerScreen'

export default function WorkerRoute() {
  const { parentId, workerId } = useLocalSearchParams<{ parentId?: string; workerId: string }>()
  return <WorkerScreen parentId={parentId} workerId={workerId} />
}
