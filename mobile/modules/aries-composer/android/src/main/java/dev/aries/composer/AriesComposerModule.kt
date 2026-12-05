package dev.aries.composer

import android.graphics.Color
import expo.modules.kotlin.functions.Queues
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition

/** The message box: text with chips in it (a picture, a file, an `@` path), as the Mac's composer has them. */
class AriesComposerModule : Module() {
  override fun definition() = ModuleDefinition {
    Name("AriesComposer")

    View(AriesComposerView::class) {
      Events("onChangeContent", "onSelectRange", "onHeight", "onPasteImage", "onPressChip", "onHold")

      Prop("content") { view: AriesComposerView, json: String ->
        view.pendingContent = json
      }
      Prop("placeholder") { view: AriesComposerView, text: String? ->
        view.editor.hint = text ?: ""
      }
      Prop("fontSize") { view: AriesComposerView, size: Double? ->
        view.fontSize = (size ?: 16.0).toFloat()
        view.styleDirty = true
      }
      Prop("lineHeight") { view: AriesComposerView, height: Double? ->
        view.lineHeight = (height ?: 22.0).toFloat()
        view.styleDirty = true
      }
      Prop("insetX") { view: AriesComposerView, inset: Double? ->
        view.insetX = (inset ?: 6.0).toFloat()
        view.styleDirty = true
      }
      Prop("insetY") { view: AriesComposerView, inset: Double? ->
        view.insetY = (inset ?: 6.0).toFloat()
        view.styleDirty = true
      }
      Prop("textColor") { view: AriesComposerView, color: Color? ->
        view.palette.text = color?.toArgb() ?: 0xFF1F1E1D.toInt()
        view.styleDirty = true
      }
      Prop("placeholderColor") { view: AriesComposerView, color: Color? ->
        view.palette.placeholder = color?.toArgb() ?: 0xFF8A8580.toInt()
        view.styleDirty = true
      }
      Prop("primaryColor") { view: AriesComposerView, color: Color? ->
        view.palette.primary = color?.toArgb() ?: 0xFFC96442.toInt()
        view.styleDirty = true
      }
      Prop("mutedColor") { view: AriesComposerView, color: Color? ->
        view.palette.muted = color?.toArgb() ?: 0xFF6B6763.toInt()
        view.styleDirty = true
      }
      Prop("destructiveColor") { view: AriesComposerView, color: Color? ->
        view.palette.destructive = color?.toArgb() ?: 0xFFD32F2F.toInt()
        view.styleDirty = true
      }
      Prop("autoFocus") { view: AriesComposerView, focus: Boolean? ->
        view.autoFocus = focus ?: false
      }

      OnViewDidUpdateProps { view: AriesComposerView ->
        view.didUpdateProps()
      }

      AsyncFunction("focus") { view: AriesComposerView ->
        view.focusEditor()
      }.runOnQueue(Queues.MAIN)

      AsyncFunction("blur") { view: AriesComposerView ->
        view.blurEditor()
      }.runOnQueue(Queues.MAIN)
    }
  }
}
