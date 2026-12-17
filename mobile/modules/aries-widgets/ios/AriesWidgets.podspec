Pod::Spec.new do |s|
  s.name           = 'AriesWidgets'
  s.version        = '1.0.0'
  s.summary        = "What the Home Screen widgets show"
  s.description    = "Keeps the usage snapshot the Home Screen widgets read in the app group, and has them drawn again"
  s.author         = ''
  s.homepage       = 'https://github.com/caoxing9/aries'
  s.platforms      = { :ios => '16.4' }
  s.source         = { git: '' }
  s.static_framework = true

  s.dependency 'ExpoModulesCore'

  s.pod_target_xcconfig = { 'DEFINES_MODULE' => 'YES' }
  s.source_files = "**/*.{h,m,swift}"
end
