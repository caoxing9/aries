// Whose agents a picker offers: this app's host's, or, under a
// `ProvidersOf`, another computer's.

import { createContext, useContext } from 'react'
import type { Provider } from '@aries/core/model'
import { useApp } from '@/store/app'

export const ProvidersOf = createContext<Provider[] | null>(null)

export function useProviders(): Provider[] {
  const given = useContext(ProvidersOf)
  const own = useApp((s) => s.providers)
  return given ?? own
}
