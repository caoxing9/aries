// The Live Activity of a computer's agents, after Lody's: on the Lock
// Screen, the conversations that wait for you, run, or just ended, most
// pressing first; on the Dynamic Island, the most pressing one and how
// many there are. The computer keeps it up to date by push; a tap opens the
// conversation (`aries://chat/<id>?host=<computer>`).

import ActivityKit
import SwiftUI
import WidgetKit

@main
struct AriesWidgets: WidgetBundle {
  var body: some Widget {
    AriesLiveActivity()
  }
}

typealias Row = AriesActivityAttributes.Row
typealias Shown = AriesActivityAttributes.ContentState

private let zh = Locale.preferredLanguages.first?.hasPrefix("zh") ?? false

/// A stage's colour and symbol.
private func stageColor(_ stage: String) -> Color {
  switch stage {
  case "question", "permission": return .orange
  case "running": return Color(red: 0.42, green: 0.66, blue: 1.0)
  case "failed": return .red
  default: return .green
  }
}

private func stageSymbol(_ stage: String) -> String {
  switch stage {
  case "question": return "questionmark.bubble.fill"
  case "permission": return "hand.raised.fill"
  case "running": return "circle.dotted.circle"
  case "failed": return "exclamationmark.triangle.fill"
  default: return "checkmark.circle.fill"
  }
}

private func chatURL(_ row: Row?, host: String) -> URL? {
  guard let row else { return URL(string: "aries://") }
  var c = URLComponents()
  c.scheme = "aries"
  c.host = "chat"
  c.path = "/" + row.id
  c.queryItems = [URLQueryItem(name: "host", value: host)]
  return c.url
}

private func moment(_ at: Double) -> Date { Date(timeIntervalSince1970: at) }

/// The time beside a row: how long it has run (or waited), counting; how
/// long ago it ended.
struct When: View {
  let row: Row
  var body: some View {
    if row.stage == "done" || row.stage == "failed" {
      Text(moment(row.at), style: .relative)
    } else {
      Text(timerInterval: moment(row.at)...Date.distantFuture, countsDown: false)
    }
  }
}

/// The agent's mark: its two letters on its stage's colour.
struct Mark: View {
  let row: Row
  var size: CGFloat = 26
  var body: some View {
    Text(row.mark.isEmpty ? "AI" : row.mark)
      .font(.system(size: size * 0.42, weight: .bold, design: .rounded))
      .foregroundStyle(.white)
      .frame(width: size, height: size)
      .background(RoundedRectangle(cornerRadius: size * 0.3, style: .continuous).fill(stageColor(row.stage).gradient))
  }
}

struct Counts: View {
  let shown: Shown
  var body: some View {
    HStack(spacing: 8) {
      if shown.waiting > 0 { Count(value: shown.waiting, stage: "permission") }
      if shown.running > 0 { Count(value: shown.running, stage: "running") }
      if shown.done > 0 { Count(value: shown.done, stage: "done") }
    }
  }
}

struct Count: View {
  let value: Int
  let stage: String
  var body: some View {
    HStack(spacing: 3) {
      Image(systemName: stageSymbol(stage))
      Text("\(value)").monospacedDigit()
    }
    .font(.caption.weight(.semibold))
    .foregroundStyle(stageColor(stage))
  }
}

struct RowView: View {
  let row: Row
  let host: String
  var body: some View {
    Link(destination: chatURL(row, host: host) ?? URL(string: "aries://")!) {
      HStack(alignment: .center, spacing: 10) {
        Mark(row: row)
        VStack(alignment: .leading, spacing: 1) {
          Text(row.title).font(.subheadline.weight(.semibold)).lineLimit(1)
          if !row.detail.isEmpty {
            Text(row.detail).font(.caption.monospaced()).foregroundStyle(.secondary).lineLimit(1)
          }
        }
        Spacer(minLength: 6)
        VStack(alignment: .trailing, spacing: 1) {
          Text(row.label).font(.caption.weight(.semibold)).foregroundStyle(stageColor(row.stage))
          When(row: row).font(.caption2).foregroundStyle(.secondary).monospacedDigit()
            .multilineTextAlignment(.trailing).frame(maxWidth: 70, alignment: .trailing)
        }
      }
    }
  }
}

/// Allow and Deny for an approval the row waits for (iOS 17+), answered in
/// the app's process (`_shared/AnswerIntent.swift`).
struct Answer: View {
  let row: Row
  let host: String
  var body: some View {
    if #available(iOS 17.0, *), row.stage == "permission", let permission = row.permission, !permission.isEmpty {
      HStack(spacing: 8) {
        Button(intent: DenyIntent(host: host, agent: row.id, permission: permission)) {
          Text(zh ? "拒绝" : "Deny").frame(maxWidth: .infinity)
        }
        .tint(.gray)
        Button(intent: AllowIntent(host: host, agent: row.id, permission: permission)) {
          Text(zh ? "允许" : "Allow").frame(maxWidth: .infinity)
        }
        .tint(stageColor("permission"))
      }
      .font(.subheadline.weight(.semibold))
      .buttonStyle(.borderedProminent)
      .buttonBorderShape(.capsule)
    }
  }
}

struct LockScreen: View {
  let shown: Shown
  let host: String
  let stale: Bool
  /// The first approval it shows, answered here.
  var asking: String? {
    shown.rows.prefix(3).first { $0.stage == "permission" && !($0.permission ?? "").isEmpty }?.id
  }
  var body: some View {
    VStack(alignment: .leading, spacing: 8) {
      HStack {
        Image(systemName: "sparkles").foregroundStyle(Color.accentColor)
        Text("Aries").font(.headline)
        if stale {
          Text(zh ? "· 可能不是最新" : "· may be out of date").font(.caption).foregroundStyle(.secondary)
        }
        Spacer()
        Counts(shown: shown)
      }
      // The Lock Screen gives it 160 points: a row fewer with the buttons.
      ForEach(shown.rows.prefix(asking == nil ? 4 : 3), id: \.id) { row in
        RowView(row: row, host: host)
        // The first approval is answered here.
        if row.id == asking {
          Answer(row: row, host: host)
        }
      }
      if shown.rows.isEmpty {
        Text(zh ? "都完成了" : "All done").font(.subheadline).foregroundStyle(.secondary)
      }
    }
    .padding(14)
  }
}

struct AriesLiveActivity: Widget {
  var body: some WidgetConfiguration {
    ActivityConfiguration(for: AriesActivityAttributes.self) { context in
      LockScreen(shown: context.state, host: context.attributes.host, stale: context.isStale)
        .activitySystemActionForegroundColor(.primary)
        .widgetURL(chatURL(context.state.rows.first, host: context.attributes.host))
    } dynamicIsland: { context in
      let shown = context.state
      let top = shown.rows.first
      let host = context.attributes.host
      return DynamicIsland {
        DynamicIslandExpandedRegion(.leading) {
          if let top {
            Mark(row: top, size: 34).padding(.leading, 4)
          }
        }
        DynamicIslandExpandedRegion(.trailing) {
          Counts(shown: shown).padding(.trailing, 4)
        }
        DynamicIslandExpandedRegion(.center) {
          if let top {
            VStack(alignment: .leading, spacing: 1) {
              Text(top.title).font(.subheadline.weight(.semibold)).lineLimit(1)
              HStack(spacing: 4) {
                Text(top.label).foregroundStyle(stageColor(top.stage))
                When(row: top).foregroundStyle(.secondary).monospacedDigit()
              }
              .font(.caption)
            }
            .frame(maxWidth: .infinity, alignment: .leading)
          } else {
            Text(zh ? "都完成了" : "All done").font(.subheadline)
          }
        }
        DynamicIslandExpandedRegion(.bottom) {
          VStack(alignment: .leading, spacing: 6) {
            if let top, !top.detail.isEmpty {
              Text(top.detail).font(.caption.monospaced()).foregroundStyle(.secondary).lineLimit(2)
                .frame(maxWidth: .infinity, alignment: .leading)
            }
            if let top {
              Answer(row: top, host: host)
            }
            ForEach(shown.rows.dropFirst().prefix(2), id: \.id) { row in
              RowView(row: row, host: host)
            }
          }
          .padding(.horizontal, 4)
        }
      } compactLeading: {
        Image(systemName: stageSymbol(top?.stage ?? "done")).foregroundStyle(stageColor(top?.stage ?? "done"))
      } compactTrailing: {
        if shown.waiting > 0 {
          Text("\(shown.waiting)").monospacedDigit().foregroundStyle(stageColor("permission"))
        } else if let top, top.stage == "running" {
          Text(timerInterval: moment(top.at)...Date.distantFuture, countsDown: false)
            .monospacedDigit().frame(maxWidth: 46).foregroundStyle(stageColor("running"))
        } else {
          Text("\(shown.done)").monospacedDigit().foregroundStyle(stageColor("done"))
        }
      } minimal: {
        Image(systemName: stageSymbol(top?.stage ?? "done")).foregroundStyle(stageColor(top?.stage ?? "done"))
      }
      .widgetURL(chatURL(top, host: host))
      .keylineTint(stageColor(top?.stage ?? "done"))
    }
  }
}
