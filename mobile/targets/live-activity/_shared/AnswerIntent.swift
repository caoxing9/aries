// Allow and Deny on the Live Activity: an approval answered without
// opening the app. The system runs these in the app's process (they are
// in both the widget and the app: `_shared`); the answer is handed to the
// app's JavaScript (`modules/aries-live-activity`, `onAnswer`), which sends
// it as a notification's Allow and Deny are sent: over the session, or
// sealed through the gateway. Foundation alone, as both targets build it.

import AppIntents
import Foundation

/// Where an answer waits for the app's JavaScript, and what says it is there.
enum LiveAnswers {
  static let key = "aries.liveActivity.answers"
  static let posted = Notification.Name("AriesLiveActivityAnswer")

  /// Hands the answer over, and waits a while for it to be taken (the app
  /// may be starting).
  static func deliver(host: String, agent: String, permission: String, allow: Bool) async {
    let id = UUID().uuidString
    let answer: [String: Any] = [
      "id": id, "host": host, "agent": agent, "permission": permission, "allow": allow,
      "at": Date().timeIntervalSince1970,
    ]
    let defaults = UserDefaults.standard
    var all = defaults.array(forKey: key) as? [[String: Any]] ?? []
    all.append(answer)
    defaults.set(all, forKey: key)
    await MainActor.run { NotificationCenter.default.post(name: posted, object: nil) }
    for _ in 0..<40 {
      let waiting = (defaults.array(forKey: key) as? [[String: Any]] ?? []).contains { $0["id"] as? String == id }
      if !waiting { return }
      try? await Task.sleep(nanoseconds: 500_000_000)
    }
  }
}

@available(iOS 17.0, *)
struct AllowIntent: LiveActivityIntent {
  static var title: LocalizedStringResource = "Allow"
  static var authenticationPolicy: IntentAuthenticationPolicy = .requiresAuthentication

  @Parameter(title: "Computer") var host: String
  @Parameter(title: "Conversation") var agent: String
  @Parameter(title: "Approval") var permission: String

  init() {}

  init(host: String, agent: String, permission: String) {
    self.host = host
    self.agent = agent
    self.permission = permission
  }

  func perform() async throws -> some IntentResult {
    await LiveAnswers.deliver(host: host, agent: agent, permission: permission, allow: true)
    return .result()
  }
}

@available(iOS 17.0, *)
struct DenyIntent: LiveActivityIntent {
  static var title: LocalizedStringResource = "Deny"

  @Parameter(title: "Computer") var host: String
  @Parameter(title: "Conversation") var agent: String
  @Parameter(title: "Approval") var permission: String

  init() {}

  init(host: String, agent: String, permission: String) {
    self.host = host
    self.agent = agent
    self.permission = permission
  }

  func perform() async throws -> some IntentResult {
    await LiveAnswers.deliver(host: host, agent: agent, permission: permission, allow: false)
    return .result()
  }
}
