Pod::Spec.new do |s|
  s.name           = 'AriesComposer'
  s.version        = '1.0.0'
  s.summary        = "The message box: text with chips in it"
  s.description    = "A text view whose pictures, files and @ paths stand in the text as chips"
  s.author         = ''
  s.homepage       = 'https://github.com/caoxing9/aries'
  s.platforms      = { :ios => '16.4' }
  s.source         = { git: '' }
  s.static_framework = true

  s.dependency 'ExpoModulesCore'

  s.pod_target_xcconfig = { 'DEFINES_MODULE' => 'YES' }
  s.source_files = "**/*.{h,m,swift}"
end
