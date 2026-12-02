#!/usr/bin/env ruby
# Overlays the CoByte native templates onto the Capacitor-generated ios/App project (macOS only).
# Usage: ruby scripts/configure-ios.rb [team_id]
# Requires the `xcodeproj` gem (bundled with CocoaPods) and a prior `npx cap add ios && npx cap sync ios`.
require 'fileutils'
require 'json'
require 'xcodeproj'

SHELL = File.expand_path('..', __dir__)
IOS = File.join(SHELL, 'ios', 'App')
TEMPLATES = File.join(SHELL, 'ios-templates')
BUNDLE_ID = 'dev.cobyte.mobile'
TEAM = ARGV[0]
abort 'ios/App not found. Run `npx cap add ios` first.' unless Dir.exist?(IOS)

project = Xcodeproj::Project.open(File.join(IOS, 'App.xcodeproj'))
app = project.targets.find { |t| t.name == 'App' } or abort 'App target missing'

def copy_group(project, templates, ios, name, target_dir)
  FileUtils.mkdir_p(File.join(ios, target_dir))
  Dir.children(File.join(templates, name)).each do |file|
    FileUtils.cp(File.join(templates, name, file), File.join(ios, target_dir, file))
  end
  project.main_group.find_subpath(target_dir, true).tap { |g| g.set_source_tree('SOURCE_ROOT'); g.set_path(target_dir) }
end

def add_sources(group, dir, targets)
  Dir.children(dir).select { |f| f.end_with?('.swift') }.each do |file|
    ref = group.files.find { |f| f.path == file } || group.new_file(file)
    targets.each { |t| t.add_file_references([ref]) unless t.source_build_phase.files_references.include?(ref) }
  end
end

shared = copy_group(project, TEMPLATES, IOS, 'Shared', 'Shared')

def new_extension(project, name, bundle_id, ios_dir)
  target = project.new_target(:app_extension, name, :ios, '16.2')
  target.build_configurations.each do |config|
    s = config.build_settings
    # Without an explicit PRODUCT_NAME both extension targets emit a bare
    # "$(PRODUCT_NAME).appex", so xcodebuild fails with "Multiple commands
    # produce .../.appex" when they are archived together.
    s['PRODUCT_NAME'] = name
    s['PRODUCT_BUNDLE_IDENTIFIER'] = bundle_id
    s['INFOPLIST_FILE'] = "#{ios_dir}/Info.plist"
    s['CODE_SIGN_ENTITLEMENTS'] = "#{ios_dir}/#{name}.entitlements"
    s['SWIFT_VERSION'] = '5.0'
    s['TARGETED_DEVICE_FAMILY'] = '1,2'
    s['MARKETING_VERSION'] = '1.0'
    s['CURRENT_PROJECT_VERSION'] = '1'
    s['SKIP_INSTALL'] = 'YES'
    s['LD_RUNPATH_SEARCH_PATHS'] = ['$(inherited)', '@executable_path/Frameworks', '@executable_path/../../Frameworks']
  end
  target
end

widget = new_extension(project, 'CoByteWidget', "#{BUNDLE_ID}.widget", 'CoByteWidget')
share = new_extension(project, 'CoByteShare', "#{BUNDLE_ID}.share", 'CoByteShare')

widget_group = copy_group(project, TEMPLATES, IOS, 'CoByteWidget', 'CoByteWidget')
share_group = copy_group(project, TEMPLATES, IOS, 'CoByteShare', 'CoByteShare')
app_group = copy_group(project, TEMPLATES, IOS, 'App', 'App')
add_sources(app_group, File.join(IOS, 'App'), [app])
add_sources(widget_group, File.join(IOS, 'CoByteWidget'), [widget])
add_sources(share_group, File.join(IOS, 'CoByteShare'), [share])
add_sources(shared, File.join(IOS, 'Shared'), [app, widget, share])

# Embed both extensions into the app (13 = PlugIns).
embed = app.copy_files_build_phases.find { |p| p.name == 'Embed Foundation Extensions' } ||
        app.new_copy_files_build_phase('Embed Foundation Extensions')
embed.dst_subfolder_spec = '13'
[widget, share].each do |ext|
  next if embed.files_references.include?(ext.product_reference)
  build_file = embed.add_file_reference(ext.product_reference)
  build_file.settings = { 'ATTRIBUTES' => ['RemoveHeadersOnCopy'] }
  app.add_dependency(ext)
end

app.build_configurations.each do |config|
  config.build_settings['CODE_SIGN_ENTITLEMENTS'] = 'App/App.entitlements'
  config.build_settings['PRODUCT_BUNDLE_IDENTIFIER'] = BUNDLE_ID
end
if TEAM && !TEAM.empty?
  project.targets.each { |t| t.build_configurations.each { |c| c.build_settings['DEVELOPMENT_TEAM'] = TEAM } }
end
# Optional manual signing: provisioning profile names per target (set by CI when secrets exist).
{ 'App' => 'COBYTE_PROFILE_APP', 'CoByteWidget' => 'COBYTE_PROFILE_WIDGET', 'CoByteShare' => 'COBYTE_PROFILE_SHARE' }.each do |name, env|
  next if ENV[env].to_s.empty?
  project.targets.find { |t| t.name == name }.build_configurations.each do |config|
    config.build_settings['CODE_SIGN_STYLE'] = 'Manual'
    config.build_settings['PROVISIONING_PROFILE_SPECIFIER'] = ENV[env]
    config.build_settings['CODE_SIGN_IDENTITY'] = 'Apple Distribution'
  end
end
project.save

# Info.plist: URL scheme, Live Activities, Face ID, remote notifications, pinned asset digest.
plist_path = File.join(IOS, 'App', 'Info.plist')
plist = Xcodeproj::Plist.read_from_path(plist_path)
plist['CFBundleURLTypes'] = [{ 'CFBundleURLName' => BUNDLE_ID, 'CFBundleURLSchemes' => ['cobyte'] }]
plist['NSSupportsLiveActivities'] = true
plist['NSFaceIDUsageDescription'] = 'Unlock CoByte and confirm sensitive approvals.'
plist['UIBackgroundModes'] = ['remote-notification']
manifest = JSON.parse(File.read(File.join(SHELL, 'www', 'asset-manifest.json')))
plist['CoByteAssetRootDigest'] = manifest.fetch('rootDigest')
Xcodeproj::Plist.write_to_path(plist, plist_path)

# Storyboard: boot through CoByteViewController so the integrity gate and plugins load.
storyboard = File.join(IOS, 'App', 'Base.lproj', 'Main.storyboard')
text = File.read(storyboard)
text.gsub!('customClass="CAPBridgeViewController" customModule="Capacitor"', 'customClass="CoByteViewController" customModule="App"')
File.write(storyboard, text)
puts "Configured iOS project (rootDigest=#{manifest['rootDigest']})."

