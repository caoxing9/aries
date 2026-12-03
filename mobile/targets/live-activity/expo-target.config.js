// The Live Activity (the Dynamic Island and the Lock Screen): what the
// agents on a computer are doing, as the computer pushes it
// (`docs/push.md`). Its own bundle id, under the app's.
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
}
