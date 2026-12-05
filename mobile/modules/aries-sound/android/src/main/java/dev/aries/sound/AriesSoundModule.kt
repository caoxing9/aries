package dev.aries.sound

import android.media.AudioAttributes
import android.media.AudioFormat
import android.media.AudioTrack
import android.util.Base64
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition

/**
 * Short sounds, given once as samples and played by name as the system's
 * own are (touch sounds): over what plays, at the system's volume, silent
 * when the phone is.
 */
class AriesSoundModule : Module() {
  private val sounds = HashMap<String, AudioTrack>()

  override fun definition() = ModuleDefinition {
    Name("AriesSound")

    Function("load") { name: String, pcm: String, rate: Int ->
      val samples = Base64.decode(pcm, Base64.DEFAULT)
      if (samples.isEmpty() || rate <= 0) return@Function
      val track = runCatching {
        AudioTrack.Builder()
          .setAudioAttributes(
            AudioAttributes.Builder()
              .setUsage(AudioAttributes.USAGE_ASSISTANCE_SONIFICATION)
              .setContentType(AudioAttributes.CONTENT_TYPE_SONIFICATION)
              .build()
          )
          .setAudioFormat(
            AudioFormat.Builder()
              .setEncoding(AudioFormat.ENCODING_PCM_16BIT)
              .setSampleRate(rate)
              .setChannelMask(AudioFormat.CHANNEL_OUT_MONO)
              .build()
          )
          // The whole of it kept, and played again from its start.
          .setTransferMode(AudioTrack.MODE_STATIC)
          .setBufferSizeInBytes(samples.size)
          .build()
          .also { it.write(samples, 0, samples.size) }
      }.getOrNull() ?: return@Function
      synchronized(sounds) { sounds.put(name, track) }?.release()
    }

    Function("play") { name: String ->
      val track = synchronized(sounds) { sounds[name] } ?: return@Function
      runCatching {
        // Still playing (pressed twice): from its start again.
        if (track.playState == AudioTrack.PLAYSTATE_PLAYING) track.stop()
        track.reloadStaticData()
        track.play()
      }
    }

    OnDestroy {
      synchronized(sounds) {
        sounds.values.forEach { runCatching { it.release() } }
        sounds.clear()
      }
    }
  }
}
