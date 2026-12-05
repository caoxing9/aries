import ExpoModulesCore
import UIKit

/// The object character a chip stands on, as an attachment in the text (U+FFFC).
private let OBJECT: unichar = 0xFFFC

/// A chip as JavaScript describes it: what it reads as and how it looks.
struct ChipSpec: Equatable {
  let key: String
  let label: String
  /// `image`, `file`, `folder` or `bot`.
  let icon: String
  /// A picture's thumbnail (a file URL).
  let thumb: String?
  /// An `@` path or conversation (the theme's colour), not an attachment.
  let mention: Bool
  let mono: Bool
  /// A file on its way up.
  let dim: Bool
  let failed: Bool
  /// What it is as copied text (`@path`, `[name]`).
  let copy: String

  init?(_ d: [String: Any]) {
    guard let key = d["key"] as? String else { return nil }
    self.key = key
    label = d["label"] as? String ?? ""
    icon = d["icon"] as? String ?? "file"
    thumb = d["thumb"] as? String
    mention = d["mention"] as? Bool ?? false
    mono = d["mono"] as? Bool ?? false
    dim = d["dim"] as? Bool ?? false
    failed = d["failed"] as? Bool ?? false
    copy = d["copy"] as? String ?? ""
  }
}

final class ChipAttachment: NSTextAttachment {
  let spec: ChipSpec

  init(spec: ChipSpec) {
    self.spec = spec
    super.init(data: nil, ofType: nil)
  }

  required init?(coder: NSCoder) {
    fatalError("not coded")
  }
}

struct Palette {
  var text: UIColor = .label
  var placeholder: UIColor = .placeholderText
  var primary: UIColor = .tintColor
  var muted: UIColor = .secondaryLabel
  var destructive: UIColor = .systemRed
}

/// The text view itself: pastes text plainly (a picture, as a picture), copies chips as what they stand for.
final class ComposerTextView: UITextView {
  var pasteImage: ((UIImage) -> Void)?
  var plainText: ((NSRange) -> String)?

  override func canPerformAction(_ action: Selector, withSender sender: Any?) -> Bool {
    if action == #selector(paste(_:)) && UIPasteboard.general.hasImages { return isEditable }
    return super.canPerformAction(action, withSender: sender)
  }

  override func paste(_ sender: Any?) {
    let board = UIPasteboard.general
    if !board.hasStrings, board.hasImages, let image = board.image {
      pasteImage?(image)
      return
    }
    if let text = board.string {
      insertText(text)
      return
    }
    super.paste(sender)
  }

  override func copy(_ sender: Any?) {
    guard selectedRange.length > 0, let text = plainText?(selectedRange) else { return super.copy(sender) }
    UIPasteboard.general.string = text
  }

  override func cut(_ sender: Any?) {
    guard selectedRange.length > 0, let range = selectedTextRange else { return super.cut(sender) }
    copy(sender)
    replace(range, withText: "")
  }
}

final class AriesComposerView: ExpoView, UITextViewDelegate, UIGestureRecognizerDelegate {
  let textView = ComposerTextView()
  let placeholderLabel = UILabel()

  let onChangeContent = EventDispatcher()
  let onSelectRange = EventDispatcher()
  let onHeight = EventDispatcher()
  let onPasteImage = EventDispatcher()
  let onPressChip = EventDispatcher()
  let onHold = EventDispatcher()

  var fontSize: CGFloat = 16
  var lineHeight: CGFloat = 22
  var insetX: CGFloat = 6
  var insetY: CGFloat = 6
  var palette = Palette()
  var autoFocus = false
  var pendingContent: String?
  var styleDirty = true

  private var focusedOnce = false
  /// The edits made here, counted: content from JavaScript older than the last of them is stale.
  private var eventCount = 0
  private var specs: [String: ChipSpec] = [:]
  private var lastHeight: CGFloat = 0
  private var applying = false
  /// A tap on a chip, to open what it stands for; a tap anywhere else is the text view's.
  private lazy var chipTap = UITapGestureRecognizer(target: self, action: #selector(tappedChip(_:)))
  /// The box held while nothing is being typed in it (the keyboard down): dictation, `onHold`. While it is
  /// typed in, a hold is the text view's own (the loupe, Paste, a word selected).
  private lazy var hold = UILongPressGestureRecognizer(target: self, action: #selector(held(_:)))

  private static let thumbs = NSCache<NSString, UIImage>()

  required init(appContext: AppContext? = nil) {
    super.init(appContext: appContext)
    textView.delegate = self
    textView.backgroundColor = .clear
    textView.textContainer.lineFragmentPadding = 0
    textView.allowsEditingTextAttributes = false
    textView.alwaysBounceVertical = false
    textView.pasteImage = { [weak self] image in self?.pasted(image) }
    textView.plainText = { [weak self] range in self?.plain(range) ?? "" }
    chipTap.delegate = self
    textView.addGestureRecognizer(chipTap)
    hold.minimumPressDuration = 0.4
    hold.delegate = self
    textView.addGestureRecognizer(hold)
    addSubview(textView)
    // One line, cut at its end: the field is a line tall while empty, and what stands at the pill's end
    // (the model, the microphone, send) leaves it little room.
    placeholderLabel.numberOfLines = 1
    placeholderLabel.lineBreakMode = .byTruncatingTail
    placeholderLabel.isUserInteractionEnabled = false
    addSubview(placeholderLabel)
  }

  // MARK: Style

  private var font: UIFont {
    UIFontMetrics(forTextStyle: .body).scaledFont(for: .systemFont(ofSize: fontSize))
  }

  private var scaledLineHeight: CGFloat {
    max(UIFontMetrics(forTextStyle: .body).scaledValue(for: lineHeight), font.lineHeight)
  }

  private var baseAttributes: [NSAttributedString.Key: Any] {
    let f = font
    let lh = scaledLineHeight
    let paragraph = NSMutableParagraphStyle()
    paragraph.minimumLineHeight = lh
    paragraph.maximumLineHeight = lh
    return [
      .font: f,
      .foregroundColor: palette.text,
      .paragraphStyle: paragraph,
      .baselineOffset: (lh - f.lineHeight) / 2,
    ]
  }

  func didUpdateProps() {
    if styleDirty {
      styleDirty = false
      restyle()
    }
    if let json = pendingContent {
      pendingContent = nil
      apply(json)
    }
    focusIfAsked()
  }

  override func didMoveToWindow() {
    super.didMoveToWindow()
    focusIfAsked()
  }

  private func focusIfAsked() {
    guard autoFocus, !focusedOnce, window != nil else { return }
    focusedOnce = true
    DispatchQueue.main.async { [weak self] in self?.textView.becomeFirstResponder() }
  }

  private func restyle() {
    textView.textContainerInset = UIEdgeInsets(top: insetY, left: insetX, bottom: insetY, right: insetX)
    textView.tintColor = palette.primary
    placeholderLabel.font = font
    placeholderLabel.textColor = palette.placeholder
    let storage = textView.textStorage
    let whole = NSRange(location: 0, length: storage.length)
    storage.beginEditing()
    storage.addAttributes(baseAttributes, range: whole)
    storage.enumerateAttribute(.attachment, in: whole) { value, range, _ in
      guard let chip = value as? ChipAttachment else { return }
      storage.addAttribute(.attachment, value: attachment(chip.spec), range: range)
    }
    storage.endEditing()
    textView.typingAttributes = baseAttributes
    setNeedsLayout()
    reportHeight()
  }

  // MARK: Content

  /// The text as JavaScript has it (each chip an object character) and the chips' keys, in order.
  /// An object character that is not a chip (the system's own: dictation's placeholder) reads as a
  /// zero-width space, so every object character JavaScript sees has its key and the offsets still match.
  private func current() -> (text: String, keys: [String]) {
    let storage = textView.textStorage
    var units = Array(storage.string.utf16)
    var keys: [String] = []
    for i in 0..<units.count where units[i] == OBJECT {
      if let chip = storage.attribute(.attachment, at: i, effectiveRange: nil) as? ChipAttachment {
        keys.append(chip.spec.key)
      } else {
        units[i] = 0x200B
      }
    }
    return (String(utf16CodeUnits: units, count: units.count), keys)
  }

  private func apply(_ json: String) {
    guard let data = json.data(using: .utf8),
      let object = try? JSONSerialization.jsonObject(with: data) as? [String: Any]
    else { return }
    let text = object["text"] as? String ?? ""
    let chips = (object["chips"] as? [[String: Any]] ?? []).compactMap(ChipSpec.init)
    let count = object["count"] as? Int ?? 0
    let caret = object["caret"] as? Int

    var changed = Set<String>()
    for spec in chips where specs[spec.key] != spec {
      if specs[spec.key] != nil { changed.insert(spec.key) }
      specs[spec.key] = spec
    }
    let keys = chips.map(\.key)
    let now = current()
    // Stale (typed here since) or the same (what was typed, sent back): the chips' looks alone.
    if count < eventCount || (now.text == text && now.keys == keys) {
      refresh(changed)
      return
    }
    // A change made in JavaScript (a chip put in, a path picked) ends what an input method composes: its
    // text is in the draft already.
    if textView.markedTextRange != nil {
      applying = true
      textView.unmarkText()
      applying = false
    }

    let out = NSMutableAttributedString()
    let base = baseAttributes
    let units = Array(text.utf16)
    var run: [unichar] = []
    var next = 0
    func flush() {
      guard !run.isEmpty else { return }
      out.append(NSAttributedString(string: String(utf16CodeUnits: run, count: run.count), attributes: base))
      run.removeAll()
    }
    for unit in units {
      if unit == OBJECT {
        flush()
        if next < keys.count, let spec = specs[keys[next]] {
          let piece = NSMutableAttributedString(attachment: attachment(spec))
          piece.addAttributes(base, range: NSRange(location: 0, length: piece.length))
          out.append(piece)
        }
        next += 1
      } else {
        run.append(unit)
      }
    }
    flush()

    applying = true
    textView.attributedText = out
    let end = out.length
    textView.selectedRange = NSRange(location: min(max(caret ?? end, 0), end), length: 0)
    textView.typingAttributes = base
    applying = false
    updatePlaceholder()
    reportHeight()
  }

  /// Chips whose look changed (a file uploaded, a theme changed) drawn again where they stand.
  private func refresh(_ keys: Set<String>) {
    guard !keys.isEmpty else { return }
    let storage = textView.textStorage
    let selection = textView.selectedRange
    storage.beginEditing()
    storage.enumerateAttribute(.attachment, in: NSRange(location: 0, length: storage.length)) { value, range, _ in
      guard let chip = value as? ChipAttachment, keys.contains(chip.spec.key), let spec = specs[chip.spec.key] else { return }
      storage.addAttribute(.attachment, value: attachment(spec), range: range)
    }
    storage.endEditing()
    textView.selectedRange = selection
  }

  private func plain(_ range: NSRange) -> String {
    let storage = textView.textStorage
    var out = ""
    storage.enumerateAttributes(in: range) { attributes, sub, _ in
      if let chip = attributes[.attachment] as? ChipAttachment {
        out += chip.spec.copy
      } else {
        out += (storage.string as NSString).substring(with: sub).replacingOccurrences(of: "\u{FFFC}", with: "")
      }
    }
    return out
  }

  // MARK: Editing

  func textViewDidChange(_ textView: UITextView) {
    guard !applying else { return }
    sanitize()
    eventCount += 1
    let now = current()
    onChangeContent(["text": now.text, "keys": now.keys, "count": eventCount])
    updatePlaceholder()
    reportHeight()
  }

  func textViewDidChangeSelection(_ textView: UITextView) {
    if textView.markedTextRange == nil { textView.typingAttributes = baseAttributes }
    let range = textView.selectedRange
    onSelectRange(["start": range.location, "end": range.location + range.length])
  }

  /// An object character with nothing on it (pasted as text) is taken out. One the system put there
  /// (dictation's placeholder) is left alone, and nothing is touched while an input method composes.
  private func sanitize() {
    guard textView.markedTextRange == nil else { return }
    let storage = textView.textStorage
    let string = storage.string as NSString
    var stray: [NSRange] = []
    for i in 0..<string.length where string.character(at: i) == OBJECT {
      if storage.attribute(.attachment, at: i, effectiveRange: nil) == nil {
        stray.append(NSRange(location: i, length: 1))
      }
    }
    guard !stray.isEmpty else { return }
    var selection = textView.selectedRange
    storage.beginEditing()
    for range in stray.reversed() {
      storage.deleteCharacters(in: range)
      if range.location < selection.location { selection.location -= 1 }
    }
    storage.endEditing()
    textView.selectedRange = NSRange(location: min(selection.location, storage.length), length: 0)
  }

  private func pasted(_ image: UIImage) {
    guard let data = image.pngData() else { return }
    let url = FileManager.default.temporaryDirectory.appendingPathComponent("pasted-\(UUID().uuidString).png")
    try? data.write(to: url)
    onPasteImage(["uri": url.absoluteString, "data": data.base64EncodedString(), "mime": "image/png", "name": "image.png"])
  }

  // MARK: Layout

  override func layoutSubviews() {
    super.layoutSubviews()
    textView.frame = bounds
    let width = max(bounds.width - insetX * 2, 0)
    let size = placeholderLabel.sizeThatFits(CGSize(width: width, height: .greatestFiniteMagnitude))
    let lh = scaledLineHeight
    placeholderLabel.frame = CGRect(x: insetX, y: insetY + max((lh - font.lineHeight) / 2, 0), width: width, height: size.height)
    updatePlaceholder()
    reportHeight()
  }

  private func updatePlaceholder() {
    placeholderLabel.isHidden = textView.textStorage.length > 0
  }

  private func reportHeight() {
    let width = bounds.width
    guard width > 0 else { return }
    let fit = textView.sizeThatFits(CGSize(width: width, height: .greatestFiniteMagnitude)).height
    let empty = scaledLineHeight + insetY * 2
    let height = ceil(max(fit, empty))
    guard abs(height - lastHeight) > 0.5 else { return }
    lastHeight = height
    onHeight(["height": height])
  }

  // MARK: Chips

  /// The chip under a point of the text view (its own coordinates), if any.
  private func chip(at point: CGPoint) -> ChipSpec? {
    guard let position = textView.closestPosition(to: point) else { return nil }
    let at = textView.offset(from: textView.beginningOfDocument, to: position)
    let storage = textView.textStorage
    // the closest position is on either side of the chip's character
    for i in [at, at - 1] where i >= 0 && i < storage.length {
      guard let chip = storage.attribute(.attachment, at: i, effectiveRange: nil) as? ChipAttachment,
        let start = textView.position(from: textView.beginningOfDocument, offset: i),
        let end = textView.position(from: start, offset: 1),
        let range = textView.textRange(from: start, to: end)
      else { continue }
      if textView.firstRect(for: range).insetBy(dx: -2, dy: -4).contains(point) { return chip.spec }
    }
    return nil
  }

  @objc private func tappedChip(_ tap: UITapGestureRecognizer) {
    guard tap.state == .ended, let spec = chip(at: tap.location(in: textView)) else { return }
    onPressChip(["key": spec.key])
  }

  @objc private func held(_ press: UILongPressGestureRecognizer) {
    if press.state == .began { onHold([:]) }
  }

  // Only a touch that starts on a chip is the chip tap's, and only one on a box not being typed in is the
  // hold's: everything else goes to the text view as before.
  func gestureRecognizer(_ gesture: UIGestureRecognizer, shouldReceive touch: UITouch) -> Bool {
    if gesture === hold { return !textView.isFirstResponder }
    return gesture !== chipTap || chip(at: touch.location(in: textView)) != nil
  }

  // On a chip, the text view's own taps and presses wait for the chip's to fail (so a tap opens the chip rather
  // than putting the caret there), and in a box not typed in, for the hold's (so holding it does not also put
  // the caret there and bring the keyboard up); its scrolling does not.
  func gestureRecognizer(_ gesture: UIGestureRecognizer, shouldBeRequiredToFailBy other: UIGestureRecognizer) -> Bool {
    (gesture === chipTap || gesture === hold) && other !== chipTap && other !== hold && other.view === textView
      && !(other is UIPanGestureRecognizer)
  }

  private func attachment(_ spec: ChipSpec) -> ChipAttachment {
    let chip = ChipAttachment(spec: spec)
    let scale = UIFontMetrics(forTextStyle: .body).scaledValue(for: 1)
    let labelFont =
      spec.mono
      ? UIFont.monospacedSystemFont(ofSize: 12.5 * scale, weight: .regular)
      : UIFont.systemFont(ofSize: 13 * scale)
    let height = round(min(scaledLineHeight - 2, 22 * scale))
    let icon = round(13 * scale)
    let thumb = spec.thumb.flatMap(thumbImage)
    let thumbSide = round(16 * scale)
    let leading: CGFloat = thumb != nil ? 3 : 6
    let gap: CGFloat = 4
    let trailing: CGFloat = 7
    let marginLeft: CGFloat = 1
    let marginRight: CGFloat = 4
    let text = spec.label as NSString
    let textAttributes: [NSAttributedString.Key: Any] = [
      .font: labelFont,
      .foregroundColor: spec.mention ? palette.primary : palette.text,
    ]
    let textWidth = min(ceil(text.size(withAttributes: textAttributes).width), 200 * scale)
    let glyphWidth = thumb != nil ? thumbSide : icon
    let chipWidth = leading + glyphWidth + gap + textWidth + trailing
    let size = CGSize(width: marginLeft + chipWidth + marginRight, height: height)

    let format = UIGraphicsImageRendererFormat()
    format.scale = traitCollection.displayScale > 0 ? traitCollection.displayScale : UIScreen.main.scale
    format.opaque = false
    let palette = self.palette
    let dark = traitCollection.userInterfaceStyle == .dark
    let image = UIGraphicsImageRenderer(size: size, format: format).image { context in
      let cg = context.cgContext
      if spec.dim { cg.setAlpha(0.5) }
      let rect = CGRect(x: marginLeft, y: 0, width: chipWidth, height: height).insetBy(dx: 0.5, dy: 0.5)
      let path = UIBezierPath(roundedRect: rect, cornerRadius: 6)
      palette.primary.withAlphaComponent(dark ? 0.12 : 0.06).setFill()
      path.fill()
      (spec.failed ? palette.destructive.withAlphaComponent(0.5) : palette.primary.withAlphaComponent(dark ? 0.3 : 0.18)).setStroke()
      path.lineWidth = 1
      path.stroke()

      var x = marginLeft + leading
      if let thumb {
        let box = CGRect(x: x, y: (height - thumbSide) / 2, width: thumbSide, height: thumbSide)
        cg.saveGState()
        UIBezierPath(roundedRect: box, cornerRadius: 3).addClip()
        let ratio = max(box.width / thumb.size.width, box.height / thumb.size.height)
        let drawn = CGSize(width: thumb.size.width * ratio, height: thumb.size.height * ratio)
        thumb.draw(in: CGRect(x: box.midX - drawn.width / 2, y: box.midY - drawn.height / 2, width: drawn.width, height: drawn.height))
        cg.restoreGState()
        x += thumbSide
      } else {
        let name: String
        switch spec.icon {
        case "image": name = "photo"
        case "folder": name = "folder"
        case "bot": name = "bubble.left"
        default: name = "doc"
        }
        let config = UIImage.SymbolConfiguration(pointSize: 11 * scale, weight: .regular)
        let tint = spec.mention ? palette.primary : (spec.failed ? palette.destructive : palette.muted)
        if let symbol = UIImage(systemName: name, withConfiguration: config)?.withTintColor(tint, renderingMode: .alwaysOriginal) {
          let s = symbol.size
          symbol.draw(in: CGRect(x: x + (icon - s.width) / 2, y: (height - s.height) / 2, width: s.width, height: s.height))
        }
        x += icon
      }
      x += gap
      let line = labelFont.lineHeight
      let style = NSMutableParagraphStyle()
      style.lineBreakMode = .byTruncatingMiddle
      var attributes = textAttributes
      attributes[.paragraphStyle] = style
      text.draw(in: CGRect(x: x, y: (height - line) / 2, width: textWidth, height: line), withAttributes: attributes)
    }
    chip.image = image
    // Centred on the text's capitals, as the Mac's chip sits in its line.
    let f = font
    chip.bounds = CGRect(x: 0, y: round((f.capHeight - height) / 2), width: size.width, height: height)
    return chip
  }

  private func thumbImage(_ uri: String) -> UIImage? {
    if let hit = Self.thumbs.object(forKey: uri as NSString) { return hit }
    let path = URL(string: uri)?.isFileURL == true ? URL(string: uri)!.path : uri
    guard let full = UIImage(contentsOfFile: path) else { return nil }
    let small = full.preparingThumbnail(of: CGSize(width: 64, height: 64 * full.size.height / max(full.size.width, 1))) ?? full
    Self.thumbs.setObject(small, forKey: uri as NSString)
    return small
  }
}
