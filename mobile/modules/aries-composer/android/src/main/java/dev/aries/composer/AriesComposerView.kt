package dev.aries.composer

import android.annotation.SuppressLint
import android.content.ClipData
import android.content.ClipboardManager
import android.content.Context
import android.graphics.Bitmap
import android.graphics.BitmapFactory
import android.graphics.Canvas
import android.graphics.Paint
import android.graphics.Path
import android.graphics.RectF
import android.graphics.Typeface
import android.net.Uri
import android.os.Build
import android.text.Editable
import android.text.InputType
import android.text.Spannable
import android.text.SpannableStringBuilder
import android.text.TextPaint
import android.text.TextUtils
import android.text.TextWatcher
import android.text.style.ReplacementSpan
import android.util.Base64
import android.util.LruCache
import android.util.TypedValue
import android.view.Gravity
import android.view.HapticFeedbackConstants
import android.view.MotionEvent
import android.view.ViewConfiguration
import android.view.ViewGroup
import android.view.inputmethod.BaseInputConnection
import android.view.inputmethod.InputMethodManager
import android.widget.EditText
import expo.modules.kotlin.AppContext
import expo.modules.kotlin.viewevent.EventDispatcher
import expo.modules.kotlin.views.ExpoView
import org.json.JSONObject
import java.io.File
import java.util.UUID
import kotlin.math.abs
import kotlin.math.ceil
import kotlin.math.hypot
import kotlin.math.max
import kotlin.math.min

/** The object character a chip stands on (U+FFFC). */
private const val OBJECT = '￼'

/** A chip as JavaScript describes it: what it reads as and how it looks. */
data class ChipSpec(
  val key: String,
  val label: String,
  /** `image`, `file`, `folder` or `bot`. */
  val icon: String,
  /** A picture's thumbnail (a file URL). */
  val thumb: String?,
  /** An `@` path or conversation (the theme's colour), not an attachment. */
  val mention: Boolean,
  val mono: Boolean,
  /** A file on its way up. */
  val dim: Boolean,
  val failed: Boolean,
  /** What it is as copied text (`@path`, `[name]`). */
  val copy: String,
) {
  companion object {
    fun from(o: JSONObject): ChipSpec? {
      val key = o.optString("key", "")
      if (key.isEmpty()) return null
      return ChipSpec(
        key = key,
        label = o.optString("label", ""),
        icon = o.optString("icon", "file"),
        thumb = if (o.has("thumb") && !o.isNull("thumb")) o.optString("thumb") else null,
        mention = o.optBoolean("mention", false),
        mono = o.optBoolean("mono", false),
        dim = o.optBoolean("dim", false),
        failed = o.optBoolean("failed", false),
        copy = o.optString("copy", ""),
      )
    }
  }
}

class Palette {
  var text: Int = 0xFF1F1E1D.toInt()
  var placeholder: Int = 0xFF8A8580.toInt()
  var primary: Int = 0xFFC96442.toInt()
  var muted: Int = 0xFF6B6763.toInt()
  var destructive: Int = 0xFFD32F2F.toInt()
}

private fun alpha(color: Int, a: Float): Int = (color and 0x00FFFFFF) or ((a * 255).toInt() shl 24)

/** A chip drawn in the line where it stands: its glyph (a picture's thumbnail) and its name. */
class ChipSpan(val spec: ChipSpec, private val owner: AriesComposerView) : ReplacementSpan() {
  private val density get() = owner.resources.displayMetrics.density
  private val scaled get() = owner.resources.displayMetrics.scaledDensity

  private fun labelPaint(base: Paint): TextPaint =
    TextPaint(base).apply {
      textSize = (if (spec.mono) 12.5f else 13f) * scaled
      typeface = if (spec.mono) Typeface.MONOSPACE else Typeface.DEFAULT
      color = if (spec.mention) owner.palette.primary else owner.palette.text
      isAntiAlias = true
    }

  private fun label(base: Paint): CharSequence =
    TextUtils.ellipsize(spec.label, labelPaint(base), 200 * density, TextUtils.TruncateAt.MIDDLE)

  private val leading get() = (if (spec.thumb != null) 3f else 6f) * density
  private val glyph get() = (if (spec.thumb != null) 16f else 13f) * scaled
  private val gap get() = 4f * density
  private val trailing get() = 7f * density
  private val marginLeft get() = 1f * density
  private val marginRight get() = 4f * density

  override fun getSize(paint: Paint, text: CharSequence?, start: Int, end: Int, fm: Paint.FontMetricsInt?): Int {
    if (fm != null) paint.getFontMetricsInt(fm)
    val lp = labelPaint(paint)
    val chip = leading + glyph + gap + lp.measureText(label(paint).toString()) + trailing
    return ceil(marginLeft + chip + marginRight).toInt()
  }

  override fun draw(canvas: Canvas, text: CharSequence?, start: Int, end: Int, x: Float, top: Int, y: Int, bottom: Int, paint: Paint) {
    val lp = labelPaint(paint)
    val name = label(paint).toString()
    val height = min(owner.lineHeightPx - 2 * density, 22 * scaled)
    val metrics = paint.fontMetrics
    val center = y + (metrics.ascent + metrics.descent) / 2
    val chipWidth = leading + glyph + gap + lp.measureText(name) + trailing
    val rect = RectF(x + marginLeft, center - height / 2, x + marginLeft + chipWidth, center + height / 2)
    val dim = if (spec.dim) 0.5f else 1f
    val dark = (owner.resources.configuration.uiMode and android.content.res.Configuration.UI_MODE_NIGHT_MASK) == android.content.res.Configuration.UI_MODE_NIGHT_YES

    val fill = Paint(Paint.ANTI_ALIAS_FLAG).apply { color = alpha(owner.palette.primary, (if (dark) 0.12f else 0.06f) * dim) }
    val stroke =
      Paint(Paint.ANTI_ALIAS_FLAG).apply {
        style = Paint.Style.STROKE
        strokeWidth = 1f * density
        color = if (spec.failed) alpha(owner.palette.destructive, 0.5f * dim) else alpha(owner.palette.primary, (if (dark) 0.3f else 0.18f) * dim)
      }
    val radius = 6f * density
    val inset = RectF(rect).apply { inset(0.5f * density, 0.5f * density) }
    canvas.drawRoundRect(inset, radius, radius, fill)
    canvas.drawRoundRect(inset, radius, radius, stroke)

    var left = rect.left + leading
    val thumb = spec.thumb?.let { owner.thumb(it) }
    if (thumb != null) {
      val box = RectF(left, center - glyph / 2, left + glyph, center + glyph / 2)
      canvas.save()
      canvas.clipPath(Path().apply { addRoundRect(box, 3f * density, 3f * density, Path.Direction.CW) })
      val ratio = max(box.width() / thumb.width, box.height() / thumb.height)
      val w = thumb.width * ratio
      val h = thumb.height * ratio
      val p = Paint(Paint.ANTI_ALIAS_FLAG or Paint.FILTER_BITMAP_FLAG).apply { alpha = (255 * dim).toInt() }
      canvas.drawBitmap(thumb, null, RectF(box.centerX() - w / 2, box.centerY() - h / 2, box.centerX() + w / 2, box.centerY() + h / 2), p)
      canvas.restore()
    } else {
      val tint = when {
        spec.mention -> owner.palette.primary
        spec.failed -> owner.palette.destructive
        else -> owner.palette.muted
      }
      drawGlyph(canvas, spec.icon, left, center, glyph, alpha(tint, dim * (android.graphics.Color.alpha(tint) / 255f)))
    }
    left += glyph + gap
    lp.color = alpha(lp.color, dim * (android.graphics.Color.alpha(lp.color) / 255f))
    val lm = lp.fontMetrics
    canvas.drawText(name, left, center - (lm.ascent + lm.descent) / 2, lp)
  }

  /** The kind's glyph, drawn in strokes (a picture, a file, a folder, a conversation). */
  private fun drawGlyph(canvas: Canvas, kind: String, left: Float, cy: Float, size: Float, color: Int) {
    val p =
      Paint(Paint.ANTI_ALIAS_FLAG).apply {
        style = Paint.Style.STROKE
        strokeWidth = 1.2f * density
        strokeJoin = Paint.Join.ROUND
        strokeCap = Paint.Cap.ROUND
        this.color = color
      }
    val s = size * 0.86f
    val l = left + (size - s) / 2
    val t = cy - s / 2
    when (kind) {
      "image" -> {
        val r = RectF(l, t + s * 0.12f, l + s, t + s * 0.88f)
        canvas.drawRoundRect(r, 2 * density, 2 * density, p)
        canvas.drawCircle(l + s * 0.32f, t + s * 0.38f, s * 0.08f, p)
        val m = Path().apply {
          moveTo(l + s * 0.1f, t + s * 0.8f)
          lineTo(l + s * 0.45f, t + s * 0.5f)
          lineTo(l + s * 0.65f, t + s * 0.66f)
          lineTo(l + s * 0.9f, t + s * 0.45f)
        }
        canvas.drawPath(m, p)
      }
      "folder" -> {
        val f = Path().apply {
          moveTo(l, t + s * 0.2f)
          lineTo(l + s * 0.38f, t + s * 0.2f)
          lineTo(l + s * 0.48f, t + s * 0.32f)
          lineTo(l + s, t + s * 0.32f)
          lineTo(l + s, t + s * 0.85f)
          lineTo(l, t + s * 0.85f)
          close()
        }
        canvas.drawPath(f, p)
      }
      "bot" -> {
        val r = RectF(l, t + s * 0.1f, l + s, t + s * 0.72f)
        canvas.drawRoundRect(r, 3 * density, 3 * density, p)
        val tail = Path().apply {
          moveTo(l + s * 0.25f, t + s * 0.72f)
          lineTo(l + s * 0.2f, t + s * 0.92f)
          lineTo(l + s * 0.45f, t + s * 0.72f)
        }
        canvas.drawPath(tail, p)
      }
      else -> {
        val d = Path().apply {
          moveTo(l + s * 0.15f, t)
          lineTo(l + s * 0.6f, t)
          lineTo(l + s * 0.85f, t + s * 0.25f)
          lineTo(l + s * 0.85f, t + s)
          lineTo(l + s * 0.15f, t + s)
          close()
          moveTo(l + s * 0.6f, t)
          lineTo(l + s * 0.6f, t + s * 0.25f)
          lineTo(l + s * 0.85f, t + s * 0.25f)
        }
        canvas.drawPath(d, p)
      }
    }
  }
}

/** The text field itself: pastes text plainly (a picture, as a picture), copies chips as what they stand for. */
@SuppressLint("ViewConstructor")
class ComposerEditText(context: Context, private val owner: AriesComposerView) : EditText(context) {
  /** The chip a touch went down on: lifted on it again, without moving or holding, it is a tap that opens it. */
  private var downChip: ChipSpec? = null
  private var downX = 0f
  private var downY = 0f
  private var downAt = 0L

  /** The box held while nothing is being typed in it: the rest of that touch is no longer the editor's. */
  private var held = false
  /** A touch down on a box not typed in becomes a hold when it stays: dictation, not the caret and the keyboard. */
  private val hold = Runnable {
    held = true
    // the editor lets go of the touch (no caret put there, no keyboard, no selection)
    val now = android.os.SystemClock.uptimeMillis()
    val cancel = MotionEvent.obtain(downAt, now, MotionEvent.ACTION_CANCEL, downX, downY, 0)
    super.onTouchEvent(cancel)
    cancel.recycle()
    performHapticFeedback(HapticFeedbackConstants.LONG_PRESS)
    owner.hold()
  }

  @SuppressLint("ClickableViewAccessibility")
  override fun onTouchEvent(e: MotionEvent): Boolean {
    when (e.actionMasked) {
      MotionEvent.ACTION_DOWN -> {
        held = false
        removeCallbacks(hold)
        if (!isFocused) postDelayed(hold, ViewConfiguration.getLongPressTimeout().toLong())
      }
      MotionEvent.ACTION_MOVE ->
        if (hypot(e.x - downX, e.y - downY) > ViewConfiguration.get(context).scaledTouchSlop) removeCallbacks(hold)
      MotionEvent.ACTION_UP, MotionEvent.ACTION_CANCEL -> removeCallbacks(hold)
    }
    if (held) {
      if (e.actionMasked == MotionEvent.ACTION_UP || e.actionMasked == MotionEvent.ACTION_CANCEL) held = false
      return true
    }
    when (e.actionMasked) {
      MotionEvent.ACTION_DOWN -> {
        downChip = owner.chipAt(e.x, e.y)
        downX = e.x
        downY = e.y
        downAt = e.eventTime
      }
      MotionEvent.ACTION_MOVE ->
        if (downChip != null && hypot(e.x - downX, e.y - downY) > ViewConfiguration.get(context).scaledTouchSlop) downChip = null
      MotionEvent.ACTION_CANCEL -> downChip = null
      MotionEvent.ACTION_UP -> {
        val chip = downChip
        downChip = null
        if (chip != null && e.eventTime - downAt < ViewConfiguration.getLongPressTimeout() && owner.chipAt(e.x, e.y)?.key == chip.key) {
          // the editor lets go of the touch (no caret put there, no keyboard), and the chip is opened
          val cancel = MotionEvent.obtain(e).apply { action = MotionEvent.ACTION_CANCEL }
          super.onTouchEvent(cancel)
          cancel.recycle()
          owner.pressChip(chip)
          return true
        }
      }
    }
    return super.onTouchEvent(e)
  }

  override fun onSelectionChanged(selStart: Int, selEnd: Int) {
    super.onSelectionChanged(selStart, selEnd)
    @Suppress("SENSELESS_COMPARISON")
    if (owner != null) owner.selectionChanged(selStart, selEnd)
  }

  override fun onTextContextMenuItem(id: Int): Boolean {
    when (id) {
      android.R.id.paste, android.R.id.pasteAsPlainText -> {
        if (owner.pasteImageIfAny()) return true
        return super.onTextContextMenuItem(android.R.id.pasteAsPlainText)
      }
      android.R.id.copy, android.R.id.cut -> {
        val a = selectionStart
        val b = selectionEnd
        if (a in 0 until b) {
          val clip = context.getSystemService(Context.CLIPBOARD_SERVICE) as ClipboardManager
          clip.setPrimaryClip(ClipData.newPlainText(null, owner.plain(a, b)))
          if (id == android.R.id.cut) text?.delete(a, b)
          return true
        }
      }
    }
    return super.onTextContextMenuItem(id)
  }
}

class AriesComposerView(context: Context, appContext: AppContext) : ExpoView(context, appContext) {
  override val shouldUseAndroidLayout = true

  val palette = Palette()
  val editor = ComposerEditText(context, this)

  private val onChangeContent by EventDispatcher()
  private val onSelectRange by EventDispatcher()
  private val onHeight by EventDispatcher()
  private val onPasteImage by EventDispatcher()
  private val onPressChip by EventDispatcher()
  private val onHold by EventDispatcher()

  var fontSize = 16f
  var lineHeight = 22f
  var insetX = 6f
  var insetY = 6f
  var autoFocus = false
  var pendingContent: String? = null
  var styleDirty = true

  private var focused = false
  /** The edits made here, counted: content from JavaScript older than the last of them is stale. */
  private var eventCount = 0
  private val specs = HashMap<String, ChipSpec>()
  private var lastHeight = 0f
  private var applying = false
  /** The chips each edit took out, in order, the latest last: an undo that puts their characters back gets them back. */
  private val removed = ArrayList<List<ChipSpec>>()

  private val dm get() = resources.displayMetrics
  val lineHeightPx: Float get() = TypedValue.applyDimension(TypedValue.COMPLEX_UNIT_SP, lineHeight, dm)

  companion object {
    private val thumbs = LruCache<String, Bitmap>(48)
  }

  /** The chip under a point of the editor (its own coordinates), if any. */
  fun chipAt(x: Float, y: Float): ChipSpec? {
    val layout = editor.layout ?: return null
    val s = editor.text ?: return null
    val lx = x - editor.totalPaddingLeft + editor.scrollX
    val ly = (y - editor.totalPaddingTop + editor.scrollY).toInt()
    val line = layout.getLineForVertical(ly)
    if (ly < layout.getLineTop(line) || ly > layout.getLineBottom(line)) return null
    val at = layout.getOffsetForHorizontal(line, lx)
    // the nearest offset is on either side of the chip's character
    for (i in listOf(at, at - 1)) {
      if (i < 0 || i >= s.length || layout.getLineForOffset(i) != line) continue
      val span = s.getSpans(i, i + 1, ChipSpan::class.java).firstOrNull { s.getSpanStart(it) == i } ?: continue
      val left = layout.getPrimaryHorizontal(i)
      val right = if (i + 1 < layout.getLineEnd(line)) layout.getPrimaryHorizontal(i + 1) else layout.getLineRight(line)
      if (lx >= min(left, right) && lx <= max(left, right)) return span.spec
    }
    return null
  }

  fun pressChip(spec: ChipSpec) {
    onPressChip(mapOf("key" to spec.key))
  }

  fun hold() {
    onHold(mapOf<String, Any>())
  }

  init {
    editor.background = null
    editor.gravity = Gravity.TOP or Gravity.START
    editor.inputType = InputType.TYPE_CLASS_TEXT or InputType.TYPE_TEXT_FLAG_MULTI_LINE or InputType.TYPE_TEXT_FLAG_CAP_SENTENCES
    editor.isVerticalScrollBarEnabled = true
    editor.includeFontPadding = false
    addView(editor, LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT))
    editor.addTextChangedListener(
      object : TextWatcher {
        override fun beforeTextChanged(s: CharSequence?, start: Int, count: Int, after: Int) {
          if (applying || count <= 0 || s !is android.text.Spanned) return
          val gone = s.getSpans(start, start + count, ChipSpan::class.java)
            .filter { s.getSpanStart(it) >= start && s.getSpanEnd(it) <= start + count }
            .sortedBy { s.getSpanStart(it) }
            .map { it.spec }
          if (gone.isEmpty()) return
          removed.add(gone)
          if (removed.size > 50) removed.removeAt(0)
        }

        override fun onTextChanged(s: CharSequence?, start: Int, before: Int, count: Int) {}

        override fun afterTextChanged(s: Editable) {
          if (applying) return
          sanitize(s)
          eventCount += 1
          val (text, keys) = current()
          onChangeContent(mapOf("text" to text, "keys" to keys, "count" to eventCount))
          post { reportHeight() }
        }
      },
    )
    editor.addOnLayoutChangeListener { _, _, _, _, _, _, _, _, _ -> reportHeight() }
  }

  // Style

  fun didUpdateProps() {
    if (styleDirty) {
      styleDirty = false
      restyle()
    }
    pendingContent?.let {
      pendingContent = null
      apply(it)
    }
    focusIfAsked()
  }

  override fun onAttachedToWindow() {
    super.onAttachedToWindow()
    focusIfAsked()
  }

  private fun focusIfAsked() {
    if (!autoFocus || focused || !isAttachedToWindow) return
    focused = true
    post { focusEditor() }
  }

  fun focusEditor() {
    editor.requestFocus()
    val imm = context.getSystemService(Context.INPUT_METHOD_SERVICE) as InputMethodManager
    imm.showSoftInput(editor, InputMethodManager.SHOW_IMPLICIT)
  }

  fun blurEditor() {
    editor.clearFocus()
    val imm = context.getSystemService(Context.INPUT_METHOD_SERVICE) as InputMethodManager
    imm.hideSoftInputFromWindow(editor.windowToken, 0)
  }

  private fun restyle() {
    editor.setTextSize(TypedValue.COMPLEX_UNIT_SP, fontSize)
    editor.setTextColor(palette.text)
    editor.setHintTextColor(palette.placeholder)
    editor.highlightColor = alpha(palette.primary, 0.3f)
    if (Build.VERSION.SDK_INT >= 29) editor.textCursorDrawable?.setTint(palette.primary)
    val lh = lineHeightPx
    if (Build.VERSION.SDK_INT >= 28) {
      editor.lineHeight = lh.toInt()
    } else {
      editor.setLineSpacing(max(lh - editor.paint.fontSpacing, 0f), 1f)
    }
    val px = TypedValue.applyDimension(TypedValue.COMPLEX_UNIT_DIP, insetX, dm).toInt()
    val py = TypedValue.applyDimension(TypedValue.COMPLEX_UNIT_DIP, insetY, dm).toInt()
    editor.setPadding(px, py, px, py)
    // The chips drawn again in the new colours and sizes.
    editor.text?.let { s ->
      for (span in s.getSpans(0, s.length, ChipSpan::class.java)) {
        val a = s.getSpanStart(span)
        val b = s.getSpanEnd(span)
        s.removeSpan(span)
        s.setSpan(ChipSpan(span.spec, this), a, b, Spannable.SPAN_EXCLUSIVE_EXCLUSIVE)
      }
    }
    editor.invalidate()
    post { reportHeight() }
  }

  // Content

  /**
   * The text as JavaScript has it (each chip an object character) and the chips' keys, in order. An
   * object character that is no chip reads as a zero-width space: every one JavaScript sees has its key.
   */
  private fun current(): Pair<String, List<String>> {
    val s = editor.text ?: return "" to emptyList()
    val out = StringBuilder(s.length)
    val keys = ArrayList<String>()
    for (i in 0 until s.length) {
      if (s[i] != OBJECT) {
        out.append(s[i])
        continue
      }
      val span = s.getSpans(i, i + 1, ChipSpan::class.java).firstOrNull { s.getSpanStart(it) == i }
      if (span != null) {
        keys.add(span.spec.key)
        out.append(OBJECT)
      } else {
        out.append('\u200B')
      }
    }
    return out.toString() to keys
  }

  private fun apply(json: String) {
    val o = try {
      JSONObject(json)
    } catch (e: Exception) {
      return
    }
    val text = o.optString("text", "")
    val list = o.optJSONArray("chips")
    val chips = ArrayList<ChipSpec>()
    if (list != null) for (i in 0 until list.length()) list.optJSONObject(i)?.let { ChipSpec.from(it) }?.let { chips.add(it) }
    val count = o.optInt("count", 0)
    val caret = if (o.has("caret") && !o.isNull("caret")) o.optInt("caret") else null

    val changed = HashSet<String>()
    for (spec in chips) {
      val before = specs[spec.key]
      if (before != spec) {
        if (before != null) changed.add(spec.key)
        specs[spec.key] = spec
      }
    }
    val keys = chips.map { it.key }
    val now = current()
    // Stale (typed here since) or the same (what was typed, sent back): the chips' looks alone.
    if (count < eventCount || (now.first == text && now.second == keys)) {
      refresh(changed)
      return
    }

    val out = SpannableStringBuilder(text)
    var next = 0
    for (i in text.indices) {
      if (text[i] != OBJECT) continue
      val spec = keys.getOrNull(next)?.let { specs[it] }
      if (spec != null) out.setSpan(ChipSpan(spec, this), i, i + 1, Spannable.SPAN_EXCLUSIVE_EXCLUSIVE)
      next += 1
    }
    // Replaced from JavaScript (sent, a draft put back): what earlier edits took out no longer comes back.
    removed.clear()
    // A change made in JavaScript (a chip put in, a path picked) ends what an input method composes: its
    // text is in the draft already; the keyboard is told to start over from the new text.
    editor.text?.let { BaseInputConnection.removeComposingSpans(it) }
    applying = true
    editor.setText(out)
    val len = editor.text?.length ?: 0
    editor.setSelection(min(max(caret ?: len, 0), len))
    applying = false
    (context.getSystemService(Context.INPUT_METHOD_SERVICE) as InputMethodManager).restartInput(editor)
    post { reportHeight() }
  }

  /** Chips whose look changed (a file uploaded, a theme changed) drawn again where they stand. */
  private fun refresh(keys: Set<String>) {
    if (keys.isEmpty()) return
    val s = editor.text ?: return
    for (span in s.getSpans(0, s.length, ChipSpan::class.java)) {
      val spec = specs[span.spec.key] ?: continue
      if (span.spec.key !in keys) continue
      val a = s.getSpanStart(span)
      val b = s.getSpanEnd(span)
      s.removeSpan(span)
      s.setSpan(ChipSpan(spec, this), a, b, Spannable.SPAN_EXCLUSIVE_EXCLUSIVE)
    }
    editor.invalidate()
  }

  fun plain(start: Int, end: Int): String {
    val s = editor.text ?: return ""
    val out = StringBuilder()
    var i = start
    while (i < end) {
      val span = s.getSpans(i, i + 1, ChipSpan::class.java).firstOrNull { s.getSpanStart(it) == i }
      if (span != null) {
        out.append(span.spec.copy)
      } else if (s[i] != OBJECT) {
        out.append(s[i])
      }
      i += 1
    }
    return out.toString()
  }

  /**
   * Object characters without their chip: an undo putting back what an edit took out gets those chips
   * back (the latest batch of as many, none of them in the text now); any other is taken out (pasted).
   */
  private fun sanitize(s: Editable) {
    // Nothing is touched while an input method composes.
    if (BaseInputConnection.getComposingSpanStart(s) >= 0) return
    val stray = (0 until s.length).filter { i -> s[i] == OBJECT && s.getSpans(i, i + 1, ChipSpan::class.java).none { s.getSpanStart(it) == i } }
    if (stray.isEmpty()) return
    val present = s.getSpans(0, s.length, ChipSpan::class.java).map { it.spec.key }.toSet()
    val batch = removed.indexOfLast { b -> b.size == stray.size && b.none { it.key in present } }
    if (batch >= 0) {
      val specsBack = removed.removeAt(batch)
      applying = true
      stray.forEachIndexed { n, i -> s.setSpan(ChipSpan(specs[specsBack[n].key] ?: specsBack[n], this), i, i + 1, Spannable.SPAN_EXCLUSIVE_EXCLUSIVE) }
      applying = false
      return
    }
    var i = s.length - 1
    while (i >= 0) {
      if (s[i] == OBJECT && s.getSpans(i, i + 1, ChipSpan::class.java).none { s.getSpanStart(it) == i }) {
        applying = true
        s.delete(i, i + 1)
        applying = false
      }
      i -= 1
    }
  }

  fun selectionChanged(start: Int, end: Int) {
    onSelectRange(mapOf("start" to start, "end" to end))
  }

  /** A picture on the clipboard (and no text): sent to JavaScript as an attachment. */
  fun pasteImageIfAny(): Boolean {
    val clip = (context.getSystemService(Context.CLIPBOARD_SERVICE) as ClipboardManager).primaryClip ?: return false
    if (clip.itemCount == 0) return false
    val item = clip.getItemAt(0)
    val uri = item.uri ?: return false
    if (!item.text.isNullOrEmpty()) return false
    val mime = context.contentResolver.getType(uri) ?: return false
    if (!mime.startsWith("image/")) return false
    return try {
      val bytes = context.contentResolver.openInputStream(uri)?.use { it.readBytes() } ?: return false
      val ext = mime.substringAfter('/').replace("jpeg", "jpg")
      val file = File(context.cacheDir, "pasted-${UUID.randomUUID()}.$ext")
      file.writeBytes(bytes)
      onPasteImage(
        mapOf(
          "uri" to Uri.fromFile(file).toString(),
          "data" to Base64.encodeToString(bytes, Base64.NO_WRAP),
          "mime" to mime,
          "name" to "image.$ext",
        ),
      )
      true
    } catch (e: Exception) {
      false
    }
  }

  // Layout

  private fun reportHeight() {
    val layout = editor.layout ?: return
    if (editor.width <= 0) return
    val lh = lineHeightPx
    val contentPx = max(layout.height.toFloat(), lh) + editor.paddingTop + editor.paddingBottom
    val height = ceil(contentPx / dm.density)
    if (abs(height - lastHeight) <= 0.5f) return
    lastHeight = height
    onHeight(mapOf("height" to height))
  }

  // Thumbnails

  fun thumb(uri: String): Bitmap? {
    thumbs.get(uri)?.let { return it }
    return try {
      val parsed = Uri.parse(uri)
      val bitmap =
        if (parsed.scheme == "content") {
          context.contentResolver.openInputStream(parsed)?.use { BitmapFactory.decodeStream(it, null, BitmapFactory.Options().apply { inSampleSize = 8 }) }
        } else {
          val path = parsed.path ?: uri
          val bounds = BitmapFactory.Options().apply { inJustDecodeBounds = true }
          BitmapFactory.decodeFile(path, bounds)
          var sample = 1
          while (bounds.outWidth / (sample * 2) >= 96 && bounds.outHeight / (sample * 2) >= 96) sample *= 2
          BitmapFactory.decodeFile(path, BitmapFactory.Options().apply { inSampleSize = sample })
        }
      bitmap?.also { thumbs.put(uri, it) }
    } catch (e: Exception) {
      null
    }
  }
}
