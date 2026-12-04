// The Live Activity (the Dynamic Island and the Lock Screen): what the
// agents on a computer are doing, as the computer pushes it
// (`docs/push.md`). Its own bundle id, under the app's.

// The agents' marks, as the model picker draws them (the desktop app's
// `features/composer/marks/*.svg`, rendered at 180px and kept outside this
// folder so they are in the extension only as its asset catalog's).
const PROVIDERS = ['claude', 'codex', 'gemini', 'antigravity', 'grok']

/** @type {import('@bacons/apple-targets/app.plugin').Config} */
module.exports = {
  type: 'widget',
  name: 'AriesActivityWidget',
  displayName: 'Aries',
  bundleIdentifier: '.LiveActivity',
  deploymentTarget: '17.0',
  frameworks: ['SwiftUI', 'WidgetKit', 'ActivityKit'],
  colors: {
    $accent: { color: '#E8875A', darkColor: '#F2A27A' },
  },
  images: Object.fromEntries(
    PROVIDERS.map((p) => [`provider-${p}`, { '3x': `../../assets/provider-marks/${p}.png` }]),
  ),
}
