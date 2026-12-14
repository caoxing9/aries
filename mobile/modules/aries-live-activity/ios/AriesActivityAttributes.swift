// What a computer's Live Activity is: the same type as the app's module
// (`modules/aries-live-activity`) and as the computer's pushes say it
// (`crates/aries-push`, `activity_state`). Change all three together.

import ActivityKit
import Foundation

public struct AriesActivityAttributes: ActivityAttributes {
  /// A conversation on it.
  public struct Row: Codable, Hashable {
    public var id: String
    /// `question`, `permission`, `running`, `failed` or `done`.
    public var stage: String
    /// The stage in the phone's language, as the computer says it.
    public var label: String
    public var title: String
    /// The agent's mark: `CC`, `CX`…
    public var mark: String
    /// What it waits on: the command, the question.
    public var detail: String
    /// The approval it waits for, answered from the Live Activity (absent
    /// from an older computer's).
    public var permission: String?
    /// When its turn began (running, waiting) or ended (Unix seconds).
    public var at: Double
  }

  public struct ContentState: Codable, Hashable {
    public var waiting: Int
    public var running: Int
    /// All that ended, those that failed among them.
    public var done: Int
    /// How many of them failed (absent from an older computer's).
    public var failed: Int?
    public var rows: [Row]
    /// The phone's Home Screen icon (`@aries/core/appIcons`' id), whose
    /// colours its mark is drawn in; absent from an older computer's.
    public var icon: String?
  }

  /// The computer's id at the push gateway: which computer it is of.
  public var host: String
}
