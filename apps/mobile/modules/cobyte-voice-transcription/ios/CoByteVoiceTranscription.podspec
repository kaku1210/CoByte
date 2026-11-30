Pod::Spec.new do |s|
  s.name = 'CoByteVoiceTranscription'
  s.version = '1.0.0'
  s.summary = 'Local recording conversion for CoByte dictation.'
  s.author = 'CoByte'
  s.homepage = 'https://cobyte.didyou.eat'
  s.platform = :ios, '18.0'
  s.source = { :path => '.' }
  s.static_framework = true
  s.dependency 'ExpoModulesCore'
  s.source_files = '*.swift'
  s.frameworks = 'AudioToolbox'
end
