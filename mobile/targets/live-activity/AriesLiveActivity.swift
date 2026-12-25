// The Live Activity of a computer's agents: on the Lock Screen, the
// conversations that wait for you, run, or just ended, most pressing first;
// on the Dynamic Island, the most pressing one and how many there are. The
// computer keeps it up to date by push; a tap opens the conversation
// (`aries://chat/<id>?host=<computer>`). Its marks are Aries's own: the app
// icon's mark (the horns) for an agent at work, each agent's maker's logo.

import ActivityKit
import SwiftUI
import WidgetKit

@main
struct AriesWidgets: WidgetBundle {
  var body: some Widget {
    AriesLiveActivity()
    // The Home Screen's (`UsageWidgets.swift`).
    AriesLimitsWidget()
    AriesUsageWidget()
  }
}

typealias Row = AriesActivityAttributes.Row
typealias Shown = AriesActivityAttributes.ContentState

private let zh = Locale.preferredLanguages.first?.hasPrefix("zh") ?? false

extension Shown {
  /// How many failed; from an older computer, which does not say, those
  /// among its rows.
  var failures: Int { failed ?? rows.filter { $0.stage == "failed" }.count }
  /// How many ended well.
  var finished: Int { max(0, done - failures) }
  /// How many wait for the usage limit to lift.
  var limits: Int { limited ?? 0 }
}

/// A stage's colour and symbol.
private func stageColor(_ stage: String) -> Color {
  switch stage {
  case "question", "permission": return .orange
  case "running": return Color(red: 0.42, green: 0.66, blue: 1.0)
  case "failed": return .red
  case "limited": return .gray
  default: return .green
  }
}

private func stageSymbol(_ stage: String) -> String {
  switch stage {
  case "question": return "questionmark.bubble.fill"
  case "permission": return "hand.raised.fill"
  case "failed": return "exclamationmark.triangle.fill"
  case "limited": return "clock.fill"
  default: return "checkmark.circle.fill"
  }
}

/// A stage's mark: the app icon's while it runs, otherwise its symbol.
struct StageIcon: View {
  let stage: String
  var size: CGFloat = 16
  var body: some View {
    if stage == "running" {
      IconMark(size: size)
    } else {
      Image(systemName: stageSymbol(stage)).foregroundStyle(stageColor(stage))
    }
  }
}

/// The Home Screen icon the phone said, for the marks drawn under it.
private struct IconKey: EnvironmentKey {
  static let defaultValue: String? = nil
}

/// The computer was not heard from for a while (`context.isStale`): what it
/// last said may no longer hold, so nothing counts on as if it still ran.
private struct StaleKey: EnvironmentKey {
  static let defaultValue = false
}

extension EnvironmentValues {
  var appIcon: String? {
    get { self[IconKey.self] }
    set { self[IconKey.self] = newValue }
  }
  var stale: Bool {
    get { self[StaleKey.self] }
    set { self[StaleKey.self] = newValue }
  }
}

/// The Home Screen icon's mark, still: the horns for the app's own (and for a
/// phone whose computer says none, or one this does not know), the magic
/// circle in the icon's colours for the others.
struct IconMark: View {
  var size: CGFloat = 16
  @Environment(\.colorScheme) private var scheme
  @Environment(\.appIcon) private var icon
  var body: some View {
    if let icon, icon != MagicCircle.fallback, MagicCircle.looks[icon] != nil {
      MagicCircle(size: size)
    } else {
      Horns()
        .fill(MagicCircle.paint(MagicCircle.fallback, scheme))
        .frame(width: size, height: size)
        .accessibilityHidden(true)
    }
  }
}

/// The app's own icon's ram's horns: `HORNS_SMALL` of `@aries/core/mark`, the
/// outline in the 1024 square (where it starts, then three points a curve).
/// Change them together.
struct Horns: Shape {
  private static let points: [CGFloat] = [
    512.0, 238.7, 525.5, 210.4, 541.3, 183.7, 560.6, 159.6, 582.0, 133.0, 607.9, 109.7, 637.1, 91.9,
    667.0, 73.6, 700.5, 61.0, 735.1, 55.7, 771.0, 50.2, 808.1, 52.6, 842.9, 63.0, 879.0, 73.8,
    912.6, 93.2, 939.7, 119.4, 965.6, 144.3, 985.5, 175.4, 997.0, 209.5, 1008.2, 242.7, 1011.4, 278.6,
    1005.6, 313.2, 999.8, 347.8, 985.0, 380.9, 962.7, 408.0, 941.9, 433.1, 914.6, 452.9, 884.0, 464.3,
    854.6, 475.2, 822.2, 478.3, 791.3, 472.6, 760.4, 466.9, 731.1, 452.4, 708.3, 430.8, 686.6, 410.4,
    671.0, 383.7, 663.5, 354.9, 659.5, 339.4, 668.8, 323.5, 684.3, 319.5, 699.8, 315.5, 715.6, 324.7,
    719.6, 340.2, 726.3, 365.7, 746.3, 387.3, 771.2, 395.8, 794.9, 403.7, 822.1, 400.1, 842.9, 386.2,
    861.7, 373.6, 874.9, 352.9, 878.1, 330.4, 881.0, 311.0, 876.4, 290.6, 865.6, 274.2, 855.7, 259.2,
    840.8, 247.7, 823.9, 241.4, 808.2, 235.6, 790.8, 234.4, 774.2, 236.8, 755.7, 239.5, 737.9, 246.4,
    722.0, 256.2, 702.2, 268.4, 685.2, 284.8, 670.9, 303.1, 653.4, 325.3, 639.7, 350.2, 628.3, 376.1,
    615.4, 405.5, 605.4, 436.2, 597.0, 467.3, 588.1, 499.7, 580.9, 532.6, 574.3, 565.6, 567.5, 600.1,
    561.4, 634.8, 556.1, 669.7, 550.8, 704.5, 546.4, 739.5, 543.1, 774.6, 539.8, 809.6, 537.7, 844.7,
    537.1, 879.9, 536.8, 893.8, 525.4, 904.6, 512.0, 904.6, 498.6, 904.6, 487.2, 893.8, 486.9, 879.9,
    486.3, 844.7, 484.2, 809.6, 480.9, 774.6, 477.6, 739.5, 473.2, 704.5, 467.9, 669.7, 462.6, 634.8,
    456.5, 600.1, 449.7, 565.6, 443.1, 532.6, 435.9, 499.7, 427.0, 467.3, 418.6, 436.2, 408.6, 405.5,
    395.7, 376.1, 384.3, 350.2, 370.6, 325.3, 353.1, 303.1, 338.8, 284.8, 321.8, 268.4, 302.0, 256.2,
    286.1, 246.4, 268.3, 239.5, 249.8, 236.8, 233.2, 234.4, 215.8, 235.6, 200.1, 241.4, 183.2, 247.7,
    168.3, 259.2, 158.4, 274.2, 147.6, 290.6, 143.0, 311.0, 145.9, 330.4, 149.1, 352.9, 162.3, 373.6,
    181.1, 386.2, 201.9, 400.1, 229.1, 403.7, 252.8, 395.8, 277.7, 387.3, 297.7, 365.7, 304.4, 340.2,
    308.4, 324.7, 324.2, 315.5, 339.7, 319.5, 355.2, 323.5, 364.5, 339.4, 360.5, 354.9, 353.0, 383.7,
    337.4, 410.4, 315.7, 430.8, 292.9, 452.4, 263.6, 466.9, 232.7, 472.6, 201.8, 478.3, 169.4, 475.2,
    140.0, 464.3, 109.4, 452.9, 82.1, 433.1, 61.3, 408.0, 39.0, 380.9, 24.2, 347.8, 18.4, 313.2,
    12.6, 278.6, 15.8, 242.7, 27.0, 209.5, 38.5, 175.4, 58.4, 144.3, 84.3, 119.4, 111.4, 93.2,
    145.0, 73.8, 181.1, 63.0, 215.9, 52.6, 253.0, 50.2, 288.9, 55.7, 323.5, 61.0, 357.0, 73.6,
    386.9, 91.9, 416.1, 109.7, 442.0, 133.0, 463.4, 159.6, 482.7, 183.7, 498.5, 210.4, 512.0, 238.7,
  ]

  func path(in rect: CGRect) -> Path {
    let k = rect.width / 1024
    func at(_ i: Int) -> CGPoint {
      CGPoint(x: rect.minX + Self.points[i] * k, y: rect.minY + Self.points[i + 1] * k)
    }
    var p = Path()
    p.move(to: at(0))
    for i in stride(from: 2, to: Self.points.count, by: 6) {
      p.addCurve(to: at(i + 4), control1: at(i), control2: at(i + 2))
    }
    p.closeSubpath()
    return p
  }
}

/// The app icon's magic circle, still (a Live Activity draws no animation of
/// its own): its two rings, the dashed ring, the octagon and the eight-pointed
/// star {8/3}, as `@aries/core/mark` has them (the runes, a texture this
/// small, left out). In the colours of the phone's Home Screen icon
/// (`MARK_LOOKS`: its neon on a dark ground, its deeper stops on a light
/// one), as the app's `WorkingMark`; the slime icons', the pet's, the
/// lotus's and the suspenders' drawn as the circle too. Its lines thicker the smaller it is.
struct MagicCircle: View {
  var size: CGFloat = 16
  @Environment(\.colorScheme) private var scheme
  @Environment(\.appIcon) private var icon

  private static let view: CGFloat = 1024
  private static let s: CGFloat = 1.28

  private static func hex(_ v: UInt32) -> Color {
    Color(red: Double(v >> 16 & 0xff) / 255, green: Double(v >> 8 & 0xff) / 255, blue: Double(v & 0xff) / 255)
  }

  /// Each icon's lines (top left to bottom right): on a light ground, on a
  /// dark one. `MARK_LOOKS` of `@aries/core/mark`; change them together.
  fileprivate static let looks: [String: (light: [UInt32], dark: [UInt32])] = [
    "horns": ([0x17171a, 0x17171a, 0x17171a], [0xf6f6f8, 0xf6f6f8, 0xf6f6f8]),
    "ember": ([0xf59a6a, 0xe06a40, 0xb8482a], [0xffe6d3, 0xf6a073, 0xe06a40]),
    "synthwave": ([0xff3fb4, 0xc04fe0, 0x14a9d6], [0xff4fc8, 0xff6fae, 0x38e1ff]),
    "slime": ([0x8ad83c, 0x3cb44a, 0x1f8a43], [0xeaffb0, 0x8cf04a, 0x2fbf5a]),
    "jelly": ([0xff6fc8, 0xd46be6, 0x9a55f5], [0xffd6f4, 0xff7ad0, 0xa05cff]),
    "inky": ([0xf59a6a, 0xe06a40, 0xb8482a], [0xffe6d3, 0xf6a073, 0xe06a40]),
    "lotus": ([0xf0a04a, 0x8a6be0, 0x3f86d8], [0xffe9c0, 0xe6dcff, 0xa9e6ff]),
    "ivory": ([0x5a3a2c, 0x3a2620, 0x1c1310], [0xfffdf8, 0xf4efe6, 0xd9cdbb]),
    "suspenders": ([0x121214, 0x6e6e73, 0xff7a1a], [0xf2f1ed, 0xa3a3a8, 0xff7a1a]),
  ]
  /// `DEFAULT_APP_ICON`: an older computer's says none.
  fileprivate static let fallback = "horns"

  /// `weightAt` of `@aries/core/mark`: 2.4× at 16pt, as drawn large from 96.
  private static func weight(_ px: CGFloat) -> CGFloat {
    let table: [(CGFloat, CGFloat)] = [(16, 2.4), (20, 2), (24, 1.7), (48, 1.25), (96, 1)]
    if px <= table[0].0 { return table[0].1 }
    for i in 1..<table.count where px <= table[i].0 {
      let (x0, y0) = table[i - 1]
      let (x1, y1) = table[i]
      return y0 + (y1 - y0) * (px - x0) / (x1 - x0)
    }
    return 1
  }

  fileprivate static func paint(_ icon: String?, _ scheme: ColorScheme) -> LinearGradient {
    let look = looks[icon ?? ""] ?? looks[fallback]!
    let lines = scheme == .dark ? look.dark : look.light
    return LinearGradient(colors: lines.map(hex), startPoint: .topLeading, endPoint: .bottomTrailing)
  }

  var body: some View {
    let paint = Self.paint(icon, scheme)
    let k = size / Self.view
    let m = Self.weight(size)
    let s = Self.s
    let dashedR = 170 * s
    let step = 2 * .pi * dashedR / 24
    ZStack {
      Ring(r: 350 * s).stroke(paint, lineWidth: 30 * m * k)
      Ring(r: 300 * s).stroke(paint, lineWidth: 14 * m * k).opacity(0.7)
      Ring(r: dashedR)
        .stroke(paint, style: StrokeStyle(lineWidth: 8 * m * k, dash: [step * 0.45 * k, step * 0.55 * k]))
        .opacity(0.65)
      Polygon(r: 150 * s, points: 8, start: -90 + 22.5, every: 1)
        .stroke(paint, style: StrokeStyle(lineWidth: 12 * m * k, lineJoin: .round))
        .opacity(0.8)
      Polygon(r: 300 * s, points: 8, start: -90, every: 3)
        .stroke(paint, style: StrokeStyle(lineWidth: 20 * m * k, lineCap: .round, lineJoin: .round))
    }
    .frame(width: size, height: size)
    .accessibilityHidden(true)
  }

  /// A circle of radius `r` (in the 1024 square) about the middle.
  private struct Ring: Shape {
    let r: CGFloat
    func path(in rect: CGRect) -> Path {
      let k = rect.width / MagicCircle.view
      return Path(ellipseIn: CGRect(x: rect.midX - r * k, y: rect.midY - r * k, width: 2 * r * k, height: 2 * r * k))
    }
  }

  /// `points` points on a circle of radius `r`, from `start` degrees, joined
  /// every `every`th: 1 the octagon, 3 the star in one stroke.
  private struct Polygon: Shape {
    let r: CGFloat
    let points: Int
    let start: CGFloat
    let every: Int
    func path(in rect: CGRect) -> Path {
      let k = rect.width / MagicCircle.view
      func at(_ i: Int) -> CGPoint {
        let a = (start + CGFloat(i % points) * 360 / CGFloat(points)) * .pi / 180
        return CGPoint(x: rect.midX + r * k * cos(a), y: rect.midY + r * k * sin(a))
      }
      var p = Path()
      p.move(to: at(0))
      for i in 1...points { p.addLine(to: at(i * every)) }
      p.closeSubpath()
      return p
    }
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
/// long ago it ended; when it goes on, for one waiting out the usage limit.
/// Stale (the computer off, asleep or its service stopped): no count, which
/// would run on for hours with nothing behind it.
struct When: View {
  let row: Row
  @Environment(\.stale) private var stale
  var body: some View {
    if stale && !["done", "failed", "limited"].contains(row.stage) {
      EmptyView()
    } else if row.stage == "limited", let until = row.until {
      Text(moment(until), style: .time)
    } else if row.stage == "done" || row.stage == "failed" || row.stage == "limited" {
      Text(moment(row.at), style: .relative)
    } else {
      Text(timerInterval: moment(row.at)...Date.distantFuture, countsDown: false)
    }
  }
}

/// An agent's maker's logo (`provider-*` in the asset catalog), by the two
/// letters the computer sends for it (`mark` of `crates/aries-push`), and
/// how it is painted: in its own colours, or as a template in `tint`.
private func logo(_ mark: String) -> (name: String, tint: Color?)? {
  switch mark {
  case "CC": return ("provider-claude", nil)
  case "CX": return ("provider-codex", .primary)
  case "GE": return ("provider-gemini", .accentColor)
  case "AG": return ("provider-antigravity", nil)
  case "GR": return ("provider-grok", .primary)
  default: return nil
  }
}

/// The agent's mark: its maker's logo on a tile, its stage a dot at the
/// corner; for an agent with none, its two letters on its stage's colour.
struct Mark: View {
  let row: Row
  var size: CGFloat = 26
  var body: some View {
    if let logo = logo(row.mark) {
      Group {
        if let tint = logo.tint {
          Image(logo.name).resizable().renderingMode(.template).foregroundStyle(tint)
        } else {
          Image(logo.name).resizable().renderingMode(.original)
        }
      }
      .scaledToFit()
      .padding(size * 0.18)
      .frame(width: size, height: size)
      .background(RoundedRectangle(cornerRadius: size * 0.3, style: .continuous).fill(.quaternary))
      .overlay(alignment: .bottomTrailing) {
        Circle()
          .fill(stageColor(row.stage))
          .frame(width: size * 0.34, height: size * 0.34)
          .overlay(Circle().stroke(.black.opacity(0.6), lineWidth: 1.5))
          .offset(x: size * 0.08, y: size * 0.08)
      }
    } else {
      Text(row.mark.isEmpty ? "AI" : row.mark)
        .font(.system(size: size * 0.42, weight: .bold, design: .rounded))
        .foregroundStyle(.white)
        .frame(width: size, height: size)
        .background(RoundedRectangle(cornerRadius: size * 0.3, style: .continuous).fill(stageColor(row.stage).gradient))
    }
  }
}

struct Counts: View {
  let shown: Shown
  var body: some View {
    HStack(spacing: 8) {
      if shown.waiting > 0 { Count(value: shown.waiting, stage: "permission") }
      if shown.running > 0 { Count(value: shown.running, stage: "running") }
      if shown.failures > 0 { Count(value: shown.failures, stage: "failed") }
      if shown.limits > 0 { Count(value: shown.limits, stage: "limited") }
      if shown.finished > 0 { Count(value: shown.finished, stage: "done") }
    }
  }
}

struct Count: View {
  let value: Int
  let stage: String
  var body: some View {
    HStack(spacing: 3) {
      StageIcon(stage: stage, size: 13)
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
  /// The first approval among the rows it can show with the buttons (two), answered here.
  var asking: String? {
    shown.rows.prefix(2).first { $0.stage == "permission" && !($0.permission ?? "").isEmpty }?.id
  }
  var body: some View {
    // The Lock Screen gives it 160 points and cuts off what is over, top and
    // bottom alike: three rows at most (two with the buttons), and fewer
    // where those would not fit (a larger text size), the header's counts
    // telling the rest; at the largest sizes, one row without its buttons.
    let most = asking == nil ? 3 : 2
    ViewThatFits(in: .vertical) {
      ForEach((1...most).reversed(), id: \.self) { rows in
        Content(shown: shown, host: host, stale: stale, asking: asking, rows: rows)
      }
      if asking != nil {
        Content(shown: shown, host: host, stale: stale, asking: nil, rows: 1)
      }
    }
    .padding(.horizontal, 14)
    .padding(.vertical, 12)
    .environment(\.stale, stale)
  }

  /// The header and the first `rows` rows.
  struct Content: View {
    let shown: Shown
    let host: String
    let stale: Bool
    let asking: String?
    let rows: Int
    var body: some View {
      VStack(alignment: .leading, spacing: 6) {
        HStack {
          IconMark(size: 18)
          Text("Aries").font(.headline)
          if stale {
            Text(zh ? "· 可能不是最新" : "· may be out of date").font(.caption).foregroundStyle(.secondary)
              .lineLimit(1)
          }
          Spacer()
          Counts(shown: shown)
        }
        ForEach(shown.rows.prefix(rows), id: \.id) { row in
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
      .frame(maxWidth: .infinity, alignment: .leading)
    }
  }
}

struct AriesLiveActivity: Widget {
  var body: some WidgetConfiguration {
    ActivityConfiguration(for: AriesActivityAttributes.self) { context in
      LockScreen(shown: context.state, host: context.attributes.host, stale: context.isStale)
        .environment(\.appIcon, context.state.icon)
        .activitySystemActionForegroundColor(.primary)
        .widgetURL(chatURL(context.state.rows.first, host: context.attributes.host))
    } dynamicIsland: { context in
      let shown = context.state
      let top = shown.rows.first
      let host = context.attributes.host
      let stale = context.isStale
      return DynamicIsland {
        DynamicIslandExpandedRegion(.leading) {
          if let top {
            Mark(row: top, size: 34).padding(.leading, 4)
          }
        }
        DynamicIslandExpandedRegion(.trailing) {
          Counts(shown: shown).padding(.trailing, 4).environment(\.appIcon, shown.icon)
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
            .environment(\.stale, stale)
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
          .environment(\.stale, stale)
        }
      } compactLeading: {
        StageIcon(stage: top?.stage ?? "done", size: 20).environment(\.appIcon, shown.icon)
      } compactTrailing: {
        if stale {
          // Not heard from: what it said ran may have stopped long ago.
          Image(systemName: "desktopcomputer.trianglebadge.exclamationmark").foregroundStyle(.secondary)
        } else if shown.waiting > 0 {
          Text("\(shown.waiting)").monospacedDigit().foregroundStyle(stageColor("permission"))
        } else if let top, top.stage == "running" {
          Text(timerInterval: moment(top.at)...Date.distantFuture, countsDown: false)
            .monospacedDigit().frame(maxWidth: 46).foregroundStyle(stageColor("running"))
        } else if shown.failures > 0 {
          Text("\(shown.failures)").monospacedDigit().foregroundStyle(stageColor("failed"))
        } else if let top, top.stage == "limited", let until = top.until {
          // "16:05", "4:05 PM": one line, smaller if it must.
          Text(moment(until), style: .time).monospacedDigit().lineLimit(1).minimumScaleFactor(0.6)
            .foregroundStyle(stageColor("limited"))
        } else {
          Text("\(shown.finished)").monospacedDigit().foregroundStyle(stageColor("done"))
        }
      } minimal: {
        StageIcon(stage: top?.stage ?? "done", size: 20).environment(\.appIcon, shown.icon)
      }
      .widgetURL(chatURL(top, host: host))
      .keylineTint(stageColor(top?.stage ?? "done"))
    }
  }
}
