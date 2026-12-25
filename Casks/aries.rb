cask "aries" do
  arch arm: "aarch64", intel: "x86_64"

  # The newest release, whichever it is: each one carries its archive
  # under this name too, so this file is not rewritten (and no commit made
  # to main) for a release. The app updates itself from there on.
  version :latest
  sha256 :no_check

  url "https://github.com/caoxing9/aries/releases/latest/download/Aries-macos-#{arch}.tar.gz"
  name "Aries"
  desc "Command your AI agents from the desktop"
  homepage "https://github.com/caoxing9/aries"

  # The app updates itself (sidebar → Update).
  auto_updates true
  depends_on macos: :ventura

  app "Aries.app"

  zap trash: [
    "~/.aries",
    "~/Library/Application Support/dev.aries.desktop",
    "~/Library/Caches/dev.aries.app",
    "~/Library/Caches/dev.aries.app.ShipIt",
    "~/Library/Preferences/dev.aries.app.plist",
    "~/Library/Saved Application State/dev.aries.app.savedState",
  ]
end
