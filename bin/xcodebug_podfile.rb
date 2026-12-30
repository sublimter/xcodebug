# CocoaPods memoizes the result of this lookup and evaluates the returned path.
# Attach after its own executable has selected and loaded the gem (including Bundler).
root = ENV['XCODEBUG_PODFILE_DIRECTORY']
if root
  # CocoaPods writes to a pipe. Flush progress before a slow dependency fetch.
  $stdout.sync = true
  guard = Module.new do
    define_method(:podfile_path_in_dir) do |dir|
      chosen = super(dir)
      if dir.to_s == root
        if ENV.delete('XCODEBUG_PODFILE_DIRECTORY')
          # Keep any options added by the launcher, and remove ours before Podfile hooks run.
          [['RUBYOPT', ' ', '-rxcodebug_podfile'], ['RUBYLIB', File::PATH_SEPARATOR, __dir__]].each do |key, separator, added|
            parts = ENV[key].to_s.split(separator, -1)
            index = parts.index(added)
            next unless index
            parts.delete_at(index)
            ENV[key] = parts.empty? ? nil : parts.join(separator)
          end
        end
        unless (dir + 'Podfile').file? && chosen && chosen.basename.to_s != 'Podfile.rb'
          raise Pod::Informative, "Podfile unavailable in #{root}."
        end
      end
      chosen
    end
  end

  if defined?(Pod::Config) && !Pod.autoload?(:Config)
    Pod::Config.prepend(guard)
  else
    TracePoint.new(:end) do |event|
      next unless event.self.is_a?(Class) && event.self.name == 'Pod::Config'
      event.disable
      event.self.prepend(guard)
    end.enable
  end
end
