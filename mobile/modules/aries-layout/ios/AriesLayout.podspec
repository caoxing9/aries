Pod::Spec.new do |s|
  s.name           = 'AriesLayout'
  s.version        = '1.0.0'
  s.summary        = "The window's shape as UIKit has it: an iPhone Duo's hinge, fold and side bar"
  s.description    = "Reports the hinge, the fold and the vertical bar the iOS 27.1 SDK describes, and lets an unfolded Duo turn sideways"
  s.author         = ''
  s.homepage       = 'https://github.com/caoxing9/aries'
  s.platforms      = { :ios => '16.4' }
  s.source         = { git: '' }
  s.static_framework = true

  s.dependency 'ExpoModulesCore'

  s.pod_target_xcconfig = { 'DEFINES_MODULE' => 'YES' }
  s.source_files = "**/*.{h,m,swift}"
end
