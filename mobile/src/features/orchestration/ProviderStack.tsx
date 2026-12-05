// Compact overlapped provider marks for multi-agent list rows, collaboration
// status pills, and coalesced delivery cards on mobile.

import { memo } from 'react'
import { View } from 'react-native'
import { providerFamily } from '@aries/core/model'
import { ProviderMark } from '@/components/ProviderMark'
import { useApp } from '@/lib/app'

const MAX_STACK = 3

export const ProviderStack = memo(function ProviderStack({
  providerIds,
  size = 14,
  ringClass = 'border-background',
}: {
  providerIds: readonly string[]
  size?: number
  /** Border color matching the surface behind the stack so overlapping circles cut out cleanly. */
  ringClass?: string
}) {
  const providers = useApp((s) => s.providers)
  const unique: string[] = []
  for (const id of providerIds) {
    if (!id || unique.includes(id)) continue
    unique.push(id)
    if (unique.length >= MAX_STACK) break
  }
  if (unique.length === 0) return null

  if (unique.length === 1) {
    const id = unique[0]
    return <ProviderMark family={providerFamily(id, providers)} provider={id} size={size} />
  }

  const box = size + 4
  const glyphSize = Math.max(10, size - 2)
  const overlap = Math.round(box * 0.36)

  return (
    <View className="flex-row items-center">
      {unique.map((id, idx) => (
        <View
          key={id}
          className={`items-center justify-center rounded-full border bg-card ${ringClass}`}
          style={{
            width: box,
            height: box,
            marginLeft: idx > 0 ? -overlap : 0,
            zIndex: unique.length - idx,
          }}
        >
          <ProviderMark family={providerFamily(id, providers)} provider={id} size={glyphSize} badge={false} />
        </View>
      ))}
    </View>
  )
})
