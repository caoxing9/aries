import { expect, it } from 'vitest'

import { isAtLeastMacOS } from './macosVersion'

it('compares the major version', () => {
  expect(isAtLeastMacOS(14, '13.7.8')).toBe(false)
  expect(isAtLeastMacOS(14, '14.0')).toBe(true)
  expect(isAtLeastMacOS(14, '27.0')).toBe(true)
})
