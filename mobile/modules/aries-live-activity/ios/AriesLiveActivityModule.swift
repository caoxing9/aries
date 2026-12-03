import ActivityKit
import ExpoModulesCore

/// The phone's side of the Live Activity (`docs/push.md`): the computer
/// starts one by push with the token that starts them, and updates and ends
/// it with that activity's own token. This hears both as Apple gives them
/// (also when a push started one while the app was not open: Apple wakes
/// the app for its token), keeps one activity per computer, and ends them
/// when asked.
public final class AriesLiveActivityModule: Module {
  private let lock = NSLock()
  private var startToken = ""
  /// The activities showing, by id: their computer and token.
  private var showing: [String: (host: String, token: String)] = [:]
  private var followed = Set<String>()
  private var tasks: [Task<Void, Never>] = []

  public func definition() -> ModuleDefinition {
    Name("AriesLiveActivity")

    Events("onStartToken", "onActivity")

    OnCreate {
      self.watch()
    }

    OnDestroy {
      self.tasks.forEach { $0.cancel() }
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
