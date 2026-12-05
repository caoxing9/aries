# crates/aries-p2p, built for the phone or simulator being built (a build
# phase: ../build-rust.sh), linked into the app as a static library.
rust_out = File.expand_path('../build/ios', __dir__)

Pod::Spec.new do |s|
  s.name           = 'AriesP2p'
  s.version        = '1.0.0'
  s.summary        = 'Peer to peer to a paired computer'
  s.description    = 'Reaches a paired computer peer to peer (iroh) and gives the app a loopback port to its bridge'
  s.author         = ''
  s.homepage       = 'https://github.com/caoxing9/aries'
  s.platforms      = { :ios => '16.4' }
  s.source         = { git: '' }
  s.static_framework = true

  s.dependency 'ExpoModulesCore'

  s.pod_target_xcconfig = {
    'DEFINES_MODULE' => 'YES',
    # The build phase writes outside the pod's sandbox (the workspace's Cargo target).
    'ENABLE_USER_SCRIPT_SANDBOXING' => 'NO',
  }
  s.user_target_xcconfig = {
    'OTHER_LDFLAGS' => "$(inherited) -L\"#{rust_out}/$(PLATFORM_NAME)\" -laries_p2p",
  }
  # What the Rust library links against (`--print native-static-libs`).
  s.frameworks = 'Network', 'Security', 'SystemConfiguration', 'CoreFoundation', 'Foundation'
  s.libraries = 'resolv', 'iconv'
  s.source_files = '**/*.{h,swift}'
  s.script_phase = {
    name: 'Build aries-p2p (Rust)',
    script: "\"#{File.expand_path('../build-rust.sh', __dir__)}\" ios \"#{rust_out}\"",
    execution_position: :before_compile,
    # Cargo knows what changed: asked every build, it answers in a second when nothing did.
    always_out_of_date: '1',
  }
end
