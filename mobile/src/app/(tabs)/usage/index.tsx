// Usage: what the agents on the computer used, from their own session logs
// (tokens, cache, an API-price estimate, by day and by model), and each
// provider's plan limits with when they reset, its banked resets to spend.
// Asked again when shown and on a pull.

import { Stack, useFocusEffect } from 'expo-router'
import { useCallback, useEffect, useState } from 'react'
import { RefreshControl, ScrollView, View } from 'react-native'
import { withHostChip } from '@/components/TabStack'
import { HistorySection, LimitsSection } from '@/features/usage/components'
import { refreshIfStale, refreshUsage, useUsage } from '@/features/usage/store'
import { useApp } from '@/lib/app'
import { t, useZh } from '@/lib/i18n'

export default function Usage() {
  useZh()
  const open = useApp((s) => s.conn.status === 'open')
  const busy = useUsage((s) => s.reading || s.loadingLimits)
  // The pull's spinner, until what it asked for came (not for the asks made on their own).
  const [pulled, setPulled] = useState(false)
  useEffect(() => {
    if (!busy) setPulled(false)
  }, [busy])
  // Shown again: asked again when it has been a while.
  useFocusEffect(
    useCallback(() => {
      if (open) refreshIfStale()
    }, [open]),
  )
  // Connected again: asked again (unless just asked, as on the tab's first showing).
  useEffect(() => {
    if (open) refreshIfStale(5_000)
  }, [open])
  return (
    <View className="flex-1 bg-grouped">
      <Stack.Screen
        options={{
          title: t('Usage'),
          ...withHostChip(),
        }}
      />
      <ScrollView
        contentInsetAdjustmentBehavior="automatic"
        contentContainerClassName="pb-32"
        refreshControl={
          <RefreshControl
            refreshing={pulled}
            onRefresh={() => {
              setPulled(true)
              refreshUsage()
            }}
          />
        }
      >
        <View className="pt-2">
          <HistorySection />
          <LimitsSection />
        </View>
      </ScrollView>
    </View>
  )
}
