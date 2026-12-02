Pod::Spec.new do |s|
  s.name           = 'AriesEdgeBlur'
  s.version        = '1.0.0'
  s.summary        = "A screen edge's blur, strongest at the edge"
  s.description    = "A blur masked by a gradient: what scrolls under a floating bar softens out, as Messages' does"
  s.author         = ''
  s.homepage       = 'https://github.com/caoxing9/aries'
  s.platforms      = { :ios => '16.4' }
  s.source         = { git: '' }
  s.static_framework = true

  s.dependency 'ExpoModulesCore'

  s.pod_target_xcconfig = { 'DEFINES_MODULE' => 'YES' }
  s.source_files = "**/*.{h,m,swift}"
end
