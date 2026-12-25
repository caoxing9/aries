const PROVIDERS = ['claude', 'codex', 'gemini', 'antigravity', 'grok']

const APP_GROUP = process.env.ARIES_APP_GROUP !== '0'

module.exports = {
  type: 'widget',
  name: 'AriesActivityWidget',
  displayName: 'Aries',
  bundleIdentifier: '.LiveActivity',
  deploymentTarget: '17.0',
  frameworks: ['SwiftUI', 'WidgetKit', 'ActivityKit'],
  ...(APP_GROUP ? { entitlements: { 'com.apple.security.application-groups': ['group.dev.aries.app'] } } : {}),
  colors: {
    $accent: { color: '#E8875A', darkColor: '#F2A27A' },
  },
  images: Object.fromEntries(PROVIDERS.map((p) => [`provider-${p}`, { '3x': `../../assets/provider-marks/${p}.png` }])),
}
