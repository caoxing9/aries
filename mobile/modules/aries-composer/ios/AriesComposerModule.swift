import ExpoModulesCore

/// The message box: text with chips in it (a picture, a file, an `@` path), as the Mac's composer has them.
public final class AriesComposerModule: Module {
  public func definition() -> ModuleDefinition {
    Name("AriesComposer")

    View(AriesComposerView.self) {
      Events("onChangeContent", "onSelectRange", "onHeight", "onPasteImage", "onPressChip", "onHold")

      Prop("content") { (view, json: String) in
        view.pendingContent = json
      }
      Prop("placeholder") { (view, text: String?) in
        view.placeholderLabel.text = text ?? ""
        view.setNeedsLayout()
      }
      Prop("fontSize") { (view, size: Double?) in
        view.fontSize = CGFloat(size ?? 16)
        view.styleDirty = true
      }
      Prop("lineHeight") { (view, height: Double?) in
        view.lineHeight = CGFloat(height ?? 22)
        view.styleDirty = true
      }
      Prop("insetX") { (view, inset: Double?) in
        view.insetX = CGFloat(inset ?? 6)
        view.styleDirty = true
      }
      Prop("insetY") { (view, inset: Double?) in
        view.insetY = CGFloat(inset ?? 6)
        view.styleDirty = true
      }
      Prop("textColor") { (view, color: UIColor?) in
        view.palette.text = color ?? .label
        view.styleDirty = true
      }
      Prop("placeholderColor") { (view, color: UIColor?) in
        view.palette.placeholder = color ?? .placeholderText
        view.styleDirty = true
      }
      Prop("primaryColor") { (view, color: UIColor?) in
        view.palette.primary = color ?? .tintColor
        view.styleDirty = true
      }
      Prop("mutedColor") { (view, color: UIColor?) in
        view.palette.muted = color ?? .secondaryLabel
        view.styleDirty = true
      }
      Prop("destructiveColor") { (view, color: UIColor?) in
        view.palette.destructive = color ?? .systemRed
        view.styleDirty = true
      }
      Prop("autoFocus") { (view, focus: Bool?) in
        view.autoFocus = focus ?? false
      }

      OnViewDidUpdateProps { (view: AriesComposerView) in
        view.didUpdateProps()
      }

      AsyncFunction("focus") { (view: AriesComposerView) in
        view.textView.becomeFirstResponder()
      }.runOnQueue(.main)

      AsyncFunction("blur") { (view: AriesComposerView) in
        view.textView.resignFirstResponder()
      }.runOnQueue(.main)
    }
  }
}
