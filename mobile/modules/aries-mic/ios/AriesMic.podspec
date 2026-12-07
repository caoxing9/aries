Pod::Spec.new do |s|
  s.name           = 'AriesMic'
  s.version        = '1.0.0'
  s.summary        = 'The microphone as 16 kHz samples, for dictation'
  s.description    = 'Records the microphone and tells its samples (16 kHz mono, 16-bit) as they are heard, with how loud they were'
  s.author         = ''
  s.homepage       = 'https://github.com/caoxing9/aries'
  s.platforms      = { :ios => '16.4' }
  s.source         = { git: '' }
  s.static_framework = true

  s.dependency 'ExpoModulesCore'
  s.frameworks = 'AVFoundation'

  s.pod_target_xcconfig = { 'DEFINES_MODULE' => 'YES' }
  s.source_files = "**/*.{h,m,swift}"
end
