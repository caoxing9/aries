import ExpoModulesCore
import UIKit

/// The phone app is portrait, but an unfolded iPhone Duo is a small tablet: its windows may turn
/// sideways (the list and the conversation side by side either way). Folded, it is a phone again,
/// and turns back upright.
public final class AriesOrientationSubscriber: ExpoAppDelegateSubscriber {
  private static let unfoldedWindows = NSHashTable<UIWindow>.weakObjects()

  static func setUnfolded(_ unfolded: Bool, in window: UIWindow) {
    guard unfoldedWindows.contains(window) != unfolded else { return }
    if unfolded { unfoldedWindows.add(window) } else { unfoldedWindows.remove(window) }
    window.rootViewController?.setNeedsUpdateOfSupportedInterfaceOrientations()
  }

  public func application(
    _ application: UIApplication, supportedInterfaceOrientationsFor window: UIWindow?
  ) -> UIInterfaceOrientationMask {
    // An iPad keeps what its Info.plist says, as Expo would without this subscriber.
    if UIDevice.current.userInterfaceIdiom == .pad {
      let orientations =
        Bundle.main.object(forInfoDictionaryKey: "UISupportedInterfaceOrientations~ipad") as? [String]
        ?? Bundle.main.object(forInfoDictionaryKey: "UISupportedInterfaceOrientations") as? [String] ?? []
      return orientations == ["UIInterfaceOrientationPortrait"] ? .portrait : .all
    }
    return window.map { Self.unfoldedWindows.contains($0) } == true ? .allButUpsideDown : .portrait
  }
}
