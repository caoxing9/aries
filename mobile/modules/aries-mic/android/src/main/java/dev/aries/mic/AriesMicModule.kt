package dev.aries.mic

import android.Manifest
import android.content.pm.PackageManager
import android.media.AudioFormat
import android.media.AudioRecord
import android.media.MediaRecorder
import android.util.Base64
import expo.modules.kotlin.exception.CodedException
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition
import java.nio.ByteBuffer
import java.nio.ByteOrder
import kotlin.concurrent.thread
import kotlin.math.min
import kotlin.math.pow
import kotlin.math.sqrt

/**
 * The microphone for dictation: 16 kHz mono 16-bit samples told (`audio`) a
 * tenth of a second at a time, each time with how loud every twentieth of a
 * second of it was. The permission is asked for by the app before `start`.
 */
class AriesMicModule : Module() {
  @Volatile private var recorder: AudioRecord? = null

  override fun definition() = ModuleDefinition {
    Name("AriesMic")

    Events("audio")

    AsyncFunction("start") { start() }

    Function("stop") { stop() }

    OnDestroy { stop() }
  }

  private fun start() {
    stop()
    val context = appContext.reactContext ?: throw CodedException("ERR_MIC", "The app is not there", null)
    if (context.checkSelfPermission(Manifest.permission.RECORD_AUDIO) != PackageManager.PERMISSION_GRANTED) {
      throw CodedException("ERR_MIC_DENIED", "The microphone is not allowed: turn it on for Aries in Settings", null)
    }
    val least = AudioRecord.getMinBufferSize(RATE, AudioFormat.CHANNEL_IN_MONO, AudioFormat.ENCODING_PCM_16BIT)
    val record = AudioRecord(
      MediaRecorder.AudioSource.VOICE_RECOGNITION,
      RATE,
      AudioFormat.CHANNEL_IN_MONO,
      AudioFormat.ENCODING_PCM_16BIT,
      maxOf(least, CHUNK * 4),
    )
    if (record.state != AudioRecord.STATE_INITIALIZED) {
      record.release()
      throw CodedException("ERR_MIC", "The microphone gives no sound", null)
    }
    record.startRecording()
    recorder = record
    thread(name = "aries-mic") {
      val samples = ShortArray(CHUNK)
      while (recorder === record) {
        val count = record.read(samples, 0, samples.size)
        if (count <= 0) break
        val bytes = ByteBuffer.allocate(count * 2).order(ByteOrder.LITTLE_ENDIAN)
        for (i in 0 until count) bytes.putShort(samples[i])
        val levels = mutableListOf<Double>()
        var from = 0
        while (from < count) {
          val to = min(from + WINDOW, count)
          var squares = 0.0
          for (i in from until to) {
            val sample = samples[i] / 32768.0
            squares += sample * sample
          }
          // As the Mac's composer has it (`pcm.ts`, `loudness`).
          levels.add(min(1.0, (sqrt(squares / (to - from)) / 0.15).pow(0.6)))
          from = to
        }
        sendEvent("audio", mapOf("audio" to Base64.encodeToString(bytes.array(), Base64.NO_WRAP), "levels" to levels))
      }
      record.release()
    }
  }

  private fun stop() {
    val record = recorder ?: return
    recorder = null
    // Its thread, seeing it is no longer the recorder, releases it.
    runCatching { record.stop() }
  }

  companion object {
    const val RATE = 16_000
    /** A tenth of a second. */
    const val CHUNK = 1600
    /** A twentieth of a second: what one bar of the composer's shows. */
    const val WINDOW = 800
  }
}
