// The Home Screen widgets: each plan's limit left (Limits) and the tokens
// the agents used, today and over 30 days (Usage), of the computer in use.
// A widget cannot reach the computer: the app keeps what its Usage tab last
// read in the app group (`src/features/usage/widget.ts`,
// `modules/aries-widgets`), and these say how old it is. A tap opens Usage.

import SwiftUI
import WidgetKit

/// As `app.config.ts` gives the app and this extension.
private let appGroup = "group.dev.aries.app"
private let snapshotKey = "aries.usage.snapshot"

// MARK: - The snapshot (`WidgetSnapshot` in `src/features/usage/widget.ts`)

struct UsageSnapshot: Codable {
  struct Window: Codable {
    let left: Double
    let resets: Double?
  }

  struct Account: Codable {
    let id: String
    let name: String
    let family: String
    let plan: String?
    let windows: [Window]
  }

  struct Totals: Codable {
    let tokens: Double
    let cost: Double
    let unpriced: Double
  }

  struct Model: Codable {
    let name: String
    let tokens: Double
  }

  struct Usage: Codable {
    let lastDay: Int
    let days: [Double]
    let today: Totals
    let month: Totals
    let models: [Model]
    let other: Double
  }

  let v: Int
  let zh: Bool
  let host: String
  let hostName: String
  let accounts: [Account]?
  let accountsAt: Double?
  let usage: Usage?
  let usageAt: Double?

  static func load() -> UsageSnapshot? {
    guard let json = UserDefaults(suiteName: appGroup)?.string(forKey: snapshotKey),
      let data = json.data(using: .utf8),
      let snapshot = try? JSONDecoder().decode(UsageSnapshot.self, from: data),
      snapshot.v == 1
    else { return nil }
    return snapshot
  }

  var url: URL? {
    var parts = URLComponents(string: "aries://usage")
    parts?.queryItems = [URLQueryItem(name: "host", value: host)]
    return parts?.url
  }
}

extension UsageSnapshot.Account {
  /// What is left at `now` and when that resets: the tightest window, one
  /// that has reset since counted full again.
  func left(at now: Date) -> (pct: Double, resets: Date?) {
    let t = now.timeIntervalSince1970
    var best: (pct: Double, resets: Date?) = (100, nil)
    for w in windows {
      if let r = w.resets, r <= t { continue }
      if w.left < best.pct || best.resets == nil && w.left == best.pct {
        best = (w.left, w.resets.map { Date(timeIntervalSince1970: $0) })
      }
    }
    return best
  }
}

// MARK: - Words

private struct Words {
  let zh: Bool

  /// "7 小时前更新", "Updated 7h ago".
  func updated(_ at: Double?, now: Date) -> String {
    guard let at else { return "" }
    let s = max(0, now.timeIntervalSince1970 - at)
    if s < 60 { return zh ? "刚刚更新" : "Just updated" }
    let m = Int(s / 60), h = Int(s / 3600), d = Int(s / 86400)
    if zh {
      return d > 0 ? "\(d) 天前更新" : h > 0 ? "\(h) 小时前更新" : "\(m) 分钟前更新"
    }
    return "Updated " + (d > 0 ? "\(d)d" : h > 0 ? "\(h)h" : "\(m)m") + " ago"
  }

  /// Until a reset: "3天14时", "5时20分", "20分"; "3d 14h", "5h 20m", "20m".
  func until(_ date: Date?, now: Date) -> String {
    guard let date else { return "—" }
    let s = max(0, Int(date.timeIntervalSince(now)))
    let d = s / 86400, h = s % 86400 / 3600, m = s % 3600 / 60
    if zh {
      return d > 0 ? "\(d)天\(h)时" : h > 0 ? "\(h)时\(m)分" : "\(max(m, 1))分"
    }
    return d > 0 ? "\(d)d \(h)h" : h > 0 ? "\(h)h \(m)m" : "\(max(m, 1))m"
  }

  /// The computer's day the report ends on: "11月30日 周一", "Mon, Nov 30".
  func day(_ day: Int) -> String {
    let f = DateFormatter()
    f.timeZone = TimeZone(identifier: "UTC")
    f.locale = Locale(identifier: zh ? "zh_CN" : "en_US")
    f.dateFormat = zh ? "M月d日 EEE" : "EEE, MMM d"
    return f.string(from: Date(timeIntervalSince1970: Double(day) * 86400))
  }

  func shortDay(_ day: Int) -> String {
    let f = DateFormatter()
    f.timeZone = TimeZone(identifier: "UTC")
    f.locale = Locale(identifier: zh ? "zh_CN" : "en_US")
    f.dateFormat = zh ? "M月d日" : "MMM d"
    return f.string(from: Date(timeIntervalSince1970: Double(day) * 86400))
  }

  /// The API-price estimate, and whether some of it has none.
  func cost(_ t: UsageSnapshot.Totals) -> String {
    let price = zh ? "API 估价 \(dollars(t.cost))" : "API est. \(dollars(t.cost))"
    guard t.unpriced > 0 else { return price }
    return price + (zh ? " · 部分无估价" : " · some unpriced")
  }

  var openApp: String { zh ? "打开 Aries 的用量页，这里会显示额度与用量" : "Open Usage in Aries to show your limits and usage here" }
  var noLimits: String { zh ? "没有可读的额度" : "No plan limits to show" }
  var noUsage: String { zh ? "电脑上的 Aries 还没给出用量" : "No usage from Aries on the computer yet" }
  var today: String { zh ? "今日" : "Today" }
  var last30: String { zh ? "近 30 天" : "30 days" }
  var average: String { zh ? "日均" : "Avg" }
  var other: String { zh ? "其他" : "Other" }
}

/// A short count: 950, 12.3K, 4.6M, 12.1B.
func compactTokens(_ v: Double) -> String {
  if v < 1_000 { return String(Int(v.rounded())) }
  if v < 1_000_000 { return String(format: "%.1fK", v / 1e3) }
  if v < 1_000_000_000 { return String(format: "%.1fM", v / 1e6) }
  return String(format: "%.1fB", v / 1e9)
}

func dollars(_ v: Double) -> String {
  v >= 100 ? "$" + Int(v.rounded()).formatted() : String(format: "$%.2f", v)
}

// MARK: - Colours

private let accent = Color(red: 0.91, green: 0.53, blue: 0.35)
private let teal = Color(red: 0.20, green: 0.78, blue: 0.69)

/// What is left: teal while plenty, orange when low, red when nearly out.
private func leftColor(_ pct: Double) -> Color {
  pct >= 30 ? teal : pct >= 10 ? .orange : .red
}

private let modelColors: [Color] = [
  teal,
  Color(red: 0.95, green: 0.45, blue: 0.50),
  Color(red: 0.56, green: 0.53, blue: 0.91),
]

// MARK: - The timeline

struct UsageEntry: TimelineEntry {
  let date: Date
  let snapshot: UsageSnapshot?
}

struct UsageProvider: TimelineProvider {
  func placeholder(in context: Context) -> UsageEntry {
    UsageEntry(date: .now, snapshot: .sample)
  }

  func getSnapshot(in context: Context, completion: @escaping (UsageEntry) -> Void) {
    completion(UsageEntry(date: .now, snapshot: UsageSnapshot.load() ?? (context.isPreview ? .sample : nil)))
  }

  /// The same snapshot every quarter hour for six hours: the countdowns and
  /// "updated … ago" move on; the app draws them again when it reads anew.
  func getTimeline(in context: Context, completion: @escaping (Timeline<UsageEntry>) -> Void) {
    let snapshot = UsageSnapshot.load()
    let now = Date()
    let entries = (0..<24).map { UsageEntry(date: now.addingTimeInterval(Double($0) * 900), snapshot: snapshot) }
    completion(Timeline(entries: entries, policy: .atEnd))
  }
}

// MARK: - Limits

struct AriesLimitsWidget: Widget {
  var body: some WidgetConfiguration {
    StaticConfiguration(kind: "AriesLimits", provider: UsageProvider()) { entry in
      LimitsView(entry: entry)
        .containerBackground(.background, for: .widget)
        .widgetURL(entry.snapshot?.url)
    }
    .configurationDisplayName(Locale.preferredLanguages.first?.hasPrefix("zh") == true ? "额度" : "Limits")
    .description(
      Locale.preferredLanguages.first?.hasPrefix("zh") == true
        ? "每个账号的额度还剩多少、何时重置。" : "What is left of each plan's limit, and when it resets."
    )
    .supportedFamilies([.systemSmall, .systemMedium])
  }
}

struct LimitsView: View {
  let entry: UsageEntry
  @Environment(\.widgetFamily) private var family

  var body: some View {
    if let snapshot = entry.snapshot, let accounts = snapshot.accounts {
      let words = Words(zh: snapshot.zh)
      let shown = Array(accounts.prefix(family == .systemSmall ? 3 : 6))
      VStack(alignment: .leading, spacing: 8) {
        HStack {
          Text(words.updated(snapshot.accountsAt, now: entry.date))
            .foregroundStyle(accent)
          Spacer(minLength: 4)
          if family != .systemSmall {
            Text(snapshot.hostName).foregroundStyle(.secondary)
          }
        }
        .font(.caption2.weight(.medium))
        .lineLimit(1)
        if shown.isEmpty {
          Spacer()
          Text(words.noLimits).font(.footnote).foregroundStyle(.secondary)
          Spacer()
        } else {
          HStack(alignment: .bottom, spacing: family == .systemSmall ? 6 : 8) {
            ForEach(shown, id: \.id) { account in
              LimitColumn(account: account, now: entry.date, words: words, small: family == .systemSmall)
                .frame(maxWidth: .infinity)
            }
          }
          .frame(maxHeight: .infinity)
        }
      }
    } else {
      Empty(words: Words(zh: entry.snapshot?.zh ?? zhSystem))
    }
  }
}

private let zhSystem = Locale.preferredLanguages.first?.hasPrefix("zh") ?? false

private struct LimitColumn: View {
  let account: UsageSnapshot.Account
  let now: Date
  let words: Words
  let small: Bool

  var body: some View {
    let (pct, resets) = account.left(at: now)
    VStack(spacing: 4) {
      HStack(alignment: .firstTextBaseline, spacing: 1) {
        Text("\(Int(pct.rounded()))")
          .font(.system(size: small ? 15 : 17, weight: .bold, design: .rounded))
        Text("%").font(.system(size: 9, weight: .semibold)).foregroundStyle(.secondary)
      }
      .monospacedDigit()
      .lineLimit(1)
      .minimumScaleFactor(0.7)
      Gauge(pct: pct)
        .frame(width: small ? 26 : 30)
        .frame(maxHeight: .infinity)
      HStack(spacing: 2) {
        ProviderLogo(family: account.family).frame(width: 10, height: 10)
        Text(account.name).lineLimit(1)
      }
      .font(.system(size: 10, weight: .medium))
      Text(words.until(resets, now: now))
        .font(.system(size: 9))
        .foregroundStyle(.secondary)
        .monospacedDigit()
        .lineLimit(1)
        .minimumScaleFactor(0.8)
    }
  }
}

/// A pill filled from the bottom by what is left.
private struct Gauge: View {
  let pct: Double
  var body: some View {
    GeometryReader { geo in
      let r = geo.size.width / 2.6
      ZStack(alignment: .bottom) {
        RoundedRectangle(cornerRadius: r, style: .continuous).fill(.quaternary)
        RoundedRectangle(cornerRadius: r, style: .continuous)
          .fill(leftColor(pct))
          .frame(height: pct <= 0 ? 0 : max(geo.size.width * 0.5, geo.size.height * pct / 100))
      }
    }
  }
}

/// An agent's maker's logo (`provider-*` in the asset catalog), as the Live Activity paints it.
private struct ProviderLogo: View {
  let family: String
  var body: some View {
    switch family {
    case "claude", "antigravity":
      Image("provider-\(family)").resizable().renderingMode(.original).scaledToFit()
    case "codex", "grok":
      Image("provider-\(family)").resizable().renderingMode(.template).scaledToFit().foregroundStyle(.primary)
    case "gemini":
      Image("provider-gemini").resizable().renderingMode(.template).scaledToFit().foregroundStyle(Color.accentColor)
    default:
      Image(systemName: "gauge.with.dots.needle.33percent").resizable().scaledToFit().foregroundStyle(.secondary)
    }
  }
}

// MARK: - Usage

struct AriesUsageWidget: Widget {
  var body: some WidgetConfiguration {
    StaticConfiguration(kind: "AriesUsage", provider: UsageProvider()) { entry in
      UsageView(entry: entry)
        .containerBackground(.background, for: .widget)
        .widgetURL(entry.snapshot?.url)
    }
    .configurationDisplayName(zhSystem ? "用量" : "Usage")
    .description(zhSystem ? "智能体今天和近 30 天用了多少 token。" : "The tokens your agents used today and over 30 days.")
    .supportedFamilies([.systemMedium, .systemLarge])
  }
}

struct UsageView: View {
  let entry: UsageEntry
  @Environment(\.widgetFamily) private var family

  var body: some View {
    if let snapshot = entry.snapshot, let usage = snapshot.usage {
      let words = Words(zh: snapshot.zh)
      let large = family == .systemLarge
      VStack(alignment: .leading, spacing: large ? 6 : 4) {
        HStack {
          Text(words.day(usage.lastDay))
          Spacer(minLength: 4)
          Text(snapshot.hostName)
        }
        .font(.caption2)
        .foregroundStyle(.secondary)
        .lineLimit(1)
        HStack(alignment: .firstTextBaseline, spacing: 4) {
          Text(compactTokens(usage.today.tokens))
            .font(.system(size: large ? 40 : 28, weight: .bold, design: .rounded))
          Text("token").font(.system(size: large ? 17 : 13, weight: .medium)).foregroundStyle(.secondary)
          Spacer(minLength: 4)
          if !large {
            Text(words.updated(snapshot.usageAt, now: entry.date)).font(.caption2).foregroundStyle(accent)
          }
        }
        .lineLimit(1)
        .minimumScaleFactor(0.6)
        Text(words.cost(usage.today))
          .font(.caption)
          .foregroundStyle(.secondary)
          .lineLimit(1)
        Bars(usage: usage, words: words, labels: large)
          .frame(maxHeight: .infinity)
        if large {
          Divider().padding(.vertical, 2)
          MonthSummary(usage: usage, words: words, updated: words.updated(snapshot.usageAt, now: entry.date))
        }
      }
    } else {
      Empty(words: Words(zh: entry.snapshot?.zh ?? zhSystem))
    }
  }
}

/// The last 30 days, a bar a day, today's brighter; the daily average dashed.
private struct Bars: View {
  let usage: UsageSnapshot.Usage
  let words: Words
  let labels: Bool

  var body: some View {
    let days = usage.days
    let peak = max(days.max() ?? 0, 1)
    let average = days.isEmpty ? 0 : days.reduce(0, +) / Double(days.count)
    VStack(spacing: 3) {
      if labels {
        HStack {
          Spacer()
          Text("--- \(words.average) \(compactTokens(average)) token")
            .font(.system(size: 10))
            .foregroundStyle(.secondary)
        }
      }
      GeometryReader { geo in
        let gap: CGFloat = days.count > 20 ? 2 : 3
        let width = max(1, (geo.size.width - gap * CGFloat(max(days.count - 1, 0))) / CGFloat(max(days.count, 1)))
        ZStack(alignment: .bottomLeading) {
          HStack(alignment: .bottom, spacing: gap) {
            ForEach(days.indices, id: \.self) { i in
              RoundedRectangle(cornerRadius: min(2, width / 2), style: .continuous)
                .fill(i == days.count - 1 ? accent : teal.opacity(0.75))
                .frame(width: width, height: max(days[i] > 0 ? 2 : 0, geo.size.height * days[i] / peak))
            }
          }
          if average > 0 {
            Path { p in
              let y = geo.size.height * (1 - average / peak)
              p.move(to: CGPoint(x: 0, y: y))
              p.addLine(to: CGPoint(x: geo.size.width, y: y))
            }
            .stroke(.secondary, style: StrokeStyle(lineWidth: 1, dash: [3, 3]))
          }
        }
      }
      if labels, days.count > 1 {
        HStack {
          Text(words.shortDay(usage.lastDay - days.count + 1))
          Spacer()
          Text(words.shortDay(usage.lastDay))
        }
        .font(.system(size: 10))
        .foregroundStyle(.secondary)
      }
    }
  }
}

/// The 30 days' total, its estimate, and the models' shares.
private struct MonthSummary: View {
  let usage: UsageSnapshot.Usage
  let words: Words
  let updated: String

  var body: some View {
    let total = max(usage.month.tokens, 1)
    let parts: [(name: String, tokens: Double, color: Color)] =
      usage.models.enumerated().map { ($0.element.name, $0.element.tokens, modelColors[$0.offset % modelColors.count]) }
      + (usage.other > 0 ? [(words.other, usage.other, Color.gray.opacity(0.6))] : [])
    VStack(alignment: .leading, spacing: 6) {
      HStack(alignment: .firstTextBaseline, spacing: 4) {
        Text(words.last30).font(.caption).foregroundStyle(.secondary)
        Text(compactTokens(usage.month.tokens)).font(.system(size: 17, weight: .bold, design: .rounded))
        Text("token").font(.caption).foregroundStyle(.secondary)
        Spacer(minLength: 4)
        Text(dollars(usage.month.cost)).font(.caption).foregroundStyle(.secondary)
      }
      .lineLimit(1)
      GeometryReader { geo in
        HStack(spacing: 2) {
          ForEach(parts.indices, id: \.self) { i in
            Capsule().fill(parts[i].color)
              .frame(width: max(2, (geo.size.width - 2 * CGFloat(parts.count - 1)) * parts[i].tokens / total))
          }
        }
      }
      .frame(height: 5)
      Grid(alignment: .leading, horizontalSpacing: 10, verticalSpacing: 3) {
        ForEach(Array(stride(from: 0, to: parts.count, by: 2)), id: \.self) { row in
          GridRow {
            ForEach(row..<min(row + 2, parts.count), id: \.self) { i in
              Share(name: parts[i].name, tokens: parts[i].tokens, total: total, color: parts[i].color)
            }
          }
        }
      }
      Text(updated).font(.system(size: 10)).foregroundStyle(accent)
    }
  }
}

private struct Share: View {
  let name: String
  let tokens: Double
  let total: Double
  let color: Color
  var body: some View {
    HStack(spacing: 4) {
      Circle().fill(color).frame(width: 6, height: 6)
      Text(name).lineLimit(1).truncationMode(.middle)
      Text("\(Int((tokens / total * 100).rounded()))%").foregroundStyle(.secondary)
      Spacer(minLength: 2)
      Text(compactTokens(tokens)).fontWeight(.semibold).monospacedDigit()
    }
    .font(.system(size: 11))
  }
}

// MARK: - Nothing yet

private struct Empty: View {
  let words: Words
  var body: some View {
    VStack(alignment: .leading, spacing: 6) {
      Image(systemName: "chart.bar.fill").foregroundStyle(accent)
      Text(words.openApp).font(.footnote).foregroundStyle(.secondary)
    }
    .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .leading)
  }
}

// MARK: - The gallery's sample

extension UsageSnapshot {
  static let sample: UsageSnapshot = {
    let now = Date().timeIntervalSince1970
    let today = Int(now / 86400)
    let days: [Double] = (0..<30).map { (i: Int) -> Double in
      let n: Int = 1 + (i * 7) % 11 + i / 3
      return Double(n) * 2e8
    }
    let month: Double = days.reduce(0, +)
    return UsageSnapshot(
      v: 1, zh: zhSystem, host: "", hostName: "Mac",
      accounts: [
        .init(id: "claude", name: "Claude", family: "claude", plan: nil, windows: [.init(left: 66, resets: now + 5 * 3600)]),
        .init(id: "codex", name: "Codex", family: "codex", plan: nil, windows: [.init(left: 92, resets: now + 3 * 86400)]),
        .init(id: "gemini", name: "Gemini", family: "gemini", plan: nil, windows: [.init(left: 18, resets: now + 2 * 3600)]),
      ],
      accountsAt: now - 600,
      usage: .init(
        lastDay: today, days: days,
        today: .init(tokens: days.last ?? 0, cost: 6.62, unpriced: 0),
        month: .init(tokens: month, cost: 812, unpriced: 0),
        models: [.init(name: "claude-opus", tokens: 4e10), .init(name: "gpt-5", tokens: 2e10)],
        other: max(0, month - 6e10)
      ),
      usageAt: now - 600
    )
  }()
}
