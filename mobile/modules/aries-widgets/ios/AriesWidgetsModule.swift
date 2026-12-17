import ExpoModulesCore
import WidgetKit

/// The app's side of the Home Screen widgets (`targets/live-activity/UsageWidgets.swift`):
/// the usage snapshot JavaScript makes (`src/features/usage/widget.ts`) kept in
/// the app group both read, and the widgets drawn again with it.
public final class AriesWidgetsModule: Module {
  /// As `app.config.ts` gives the app and the widget's extension, and `UsageWidgets.swift` reads it.
  private static let group = "group.dev.aries.app"
  private static let key = "aries.usage.snapshot"
  private static let kinds = ["AriesLimits", "AriesUsage"]

  /// The group's defaults; none when the build has no app group (signed without it).
  private static var shared: UserDefaults? {
    guard FileManager.default.containerURL(forSecurityApplicationGroupIdentifier: group) != nil else { return nil }
    return UserDefaults(suiteName: group)
  }

  public func definition() -> ModuleDefinition {
    Name("AriesWidgets")

    /// Whether there are widgets to keep it for: the app group is there (iOS 17+, which the widgets need).
    Function("supported") { () -> Bool in
      if #available(iOS 17.0, *) { return Self.shared != nil }
      return false
    }

    /// The snapshot kept (JSON); empty when there is none.
    Function("read") { () -> String in
      Self.shared?.string(forKey: Self.key) ?? ""
    }

    /// Keeps `json` and has the widgets drawn again with it.
    Function("write") { (json: String) in
      guard let defaults = Self.shared else { return }
      defaults.set(json, forKey: Self.key)
      for kind in Self.kinds { WidgetCenter.shared.reloadTimelines(ofKind: kind) }
    }
  }
}
