import ActivityKit
import Foundation
import ExpoModulesCore

/// The phone's side of the Live Activity (`docs/push.md`): the computer
/// starts one by push with the token that starts them, and updates and ends
/// it with that activity's own token. This hears both as Apple gives them
/// (also when a push started one while the app was not open: Apple wakes
/// the app for its token), keeps one activity per computer, and ends them
/// when asked. An approval answered on it (Allow, Deny: `AnswerIntent` in
/// the widget's `_shared`) is handed to JavaScript to send. One gone stale
/// (its computer unheard for a while: off, asleep, its service stopped) is
/// ended when the app opens: the computer starts a new one when it is back.
public final class AriesLiveActivityModule: Module {
  /// As `LiveAnswers` in the widget's `_shared/AnswerIntent.swift` has them.
  private static let answersKey = "aries.liveActivity.answers"
  private static let answerPosted = Notification.Name("AriesLiveActivityAnswer")
  private var answerObserver: NSObjectProtocol?

  private let lock = NSLock()
  private var startToken = ""
  /// The activities showing, by id: their computer and token.
  private var showing: [String: (host: String, token: String)] = [:]
  private var followed = Set<String>()
  private var tasks: [Task<Void, Never>] = []

  public func definition() -> ModuleDefinition {
    Name("AriesLiveActivity")

    Events("onStartToken", "onActivity", "onAnswer")

    OnCreate {
      self.watch()
      self.endStale()
      self.answerObserver = NotificationCenter.default.addObserver(
        forName: Self.answerPosted, object: nil, queue: .main
      ) { [weak self] _ in
        self?.sendEvent("onAnswer", [:])
      }
    }

    OnAppEntersForeground {
      self.endStale()
    }

    OnDestroy {
      self.tasks.forEach { $0.cancel() }
      if let observer = self.answerObserver {
        NotificationCenter.default.removeObserver(observer)
      }
    }

    /// The approvals answered on the Live Activity, not yet sent:
    /// `{ id, host, agent, permission, allow, at }`.
    Function("answers") { () -> [[String: Any]] in
      UserDefaults.standard.array(forKey: Self.answersKey) as? [[String: Any]] ?? []
    }

    /// An answer sent (or too old to send): off the list.
    Function("answered") { (id: String) in
      let defaults = UserDefaults.standard
      let left = (defaults.array(forKey: Self.answersKey) as? [[String: Any]] ?? []).filter { $0["id"] as? String != id }
      defaults.set(left, forKey: Self.answersKey)
    }

    /// Live Activities can be started by push here, and are allowed.
    Function("supported") { () -> Bool in
      if #available(iOS 17.2, *) {
        return ActivityAuthorizationInfo().areActivitiesEnabled
      }
      return false
    }

    /// The token that starts one (hex); empty until Apple gives it.
    Function("startToken") { () -> String in
      self.locked { self.startToken }
    }

    /// The activities showing: `{ id, host, token }`.
    Function("activities") { () -> [[String: String]] in
      self.locked { self.showing.map { ["id": $0.key, "host": $0.value.host, "token": $0.value.token] } }
    }

    /// Ends the activities of computer `host` (all of them when nil) at once.
    AsyncFunction("end") { (host: String?) in
      guard #available(iOS 17.2, *) else { return }
      for activity in Activity<AriesActivityAttributes>.activities where host == nil || activity.attributes.host == host {
        await activity.end(nil, dismissalPolicy: .immediate)
      }
    }
  }

  private func locked<T>(_ body: () -> T) -> T {
    lock.lock()
    defer { lock.unlock() }
    return body()
  }

  /// Ends the activities whose computer has not been heard from by their
  /// stale date, leaving what they last said on the Lock Screen a little.
  private func endStale() {
    guard #available(iOS 17.2, *) else { return }
    Task {
      for activity in Activity<AriesActivityAttributes>.activities where activity.activityState == .stale {
        await activity.end(nil, dismissalPolicy: .after(Date().addingTimeInterval(15 * 60)))
      }
    }
  }

  private func watch() {
    guard #available(iOS 17.2, *) else { return }
    tasks.append(Task { [weak self] in
      for await data in Activity<AriesActivityAttributes>.pushToStartTokenUpdates {
        let token = data.map { String(format: "%02x", $0) }.joined()
        guard let self else { return }
        self.locked { self.startToken = token }
        self.sendEvent("onStartToken", ["token": token])
      }
    })
    for activity in Activity<AriesActivityAttributes>.activities {
      follow(activity)
    }
    tasks.append(Task { [weak self] in
      for await activity in Activity<AriesActivityAttributes>.activityUpdates {
        guard let self else { return }
        self.follow(activity)
        // One per computer: a newer start takes the older's place.
        for other in Activity<AriesActivityAttributes>.activities
        where other.id != activity.id && other.attributes.host == activity.attributes.host && other.activityState == .active {
          await other.end(nil, dismissalPolicy: .immediate)
        }
      }
    })
  }

  @available(iOS 17.2, *)
  private func follow(_ activity: Activity<AriesActivityAttributes>) {
    let fresh = locked { followed.insert(activity.id).inserted }
    guard fresh else { return }
    let (id, host) = (activity.id, activity.attributes.host)
    tasks.append(Task { [weak self] in
      for await data in activity.pushTokenUpdates {
        let token = data.map { String(format: "%02x", $0) }.joined()
        guard let self else { return }
        self.locked { self.showing[id] = (host, token) }
        self.sendEvent("onActivity", ["id": id, "host": host, "token": token])
      }
    })
    tasks.append(Task { [weak self] in
      for await state in activity.activityStateUpdates where state == .ended || state == .dismissed {
        guard let self else { return }
        let had = self.locked { self.showing.removeValue(forKey: id) != nil }
        if had {
          self.sendEvent("onActivity", ["id": id, "host": host, "token": ""])
        }
        return
      }
    })
  }
}
