Pod::Spec.new do |s|
  s.name           = 'AriesLiveActivity'
  s.version        = '1.0.0'
  s.summary        = "The Live Activity's tokens"
  s.description    = "Hears the tokens a computer starts and updates the phone's Live Activity with, and ends one"
  s.author         = ''
  s.homepage       = 'https://github.com/caoxing9/aries'
  s.platforms      = { :ios => '16.4' }
  s.source         = { git: '' }
  s.static_framework = true

  s.dependency 'ExpoModulesCore'

  s.pod_target_xcconfig = { 'DEFINES_MODULE' => 'YES' }
  s.source_files = "**/*.{h,m,swift}"
end
