Pod::Spec.new do |s|
  s.name           = 'AriesSound'
  s.version        = '1.0.0'
  s.summary        = 'Short sounds, played as the system plays its own'
  s.description    = 'Keeps short sounds given as samples and plays them as system sounds: mixed with what plays, silent when the phone is'
  s.author         = ''
  s.homepage       = 'https://github.com/caoxing9/aries'
  s.platforms      = { :ios => '16.4' }
  s.source         = { git: '' }
  s.static_framework = true

  s.dependency 'ExpoModulesCore'
  s.frameworks = 'AudioToolbox'

  s.pod_target_xcconfig = { 'DEFINES_MODULE' => 'YES' }
  s.source_files = "**/*.{h,m,swift}"
end
