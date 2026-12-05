import AudioToolbox
import ExpoModulesCore

/// Short sounds, given once as samples and played by name as system sounds:
/// over what plays (music goes on), at the ringer's volume, silent when the
/// phone is. The audio session is not touched.
public class AriesSoundModule: Module {
  private var sounds: [String: SystemSoundID] = [:]

  public func definition() -> ModuleDefinition {
    Name("AriesSound")

    Function("load") { (name: String, pcm: String, rate: Int) in
      guard let samples = Data(base64Encoded: pcm), !samples.isEmpty, rate > 0 else { return }
      // A system sound is a file: the samples as a WAV, in the temporary folder.
      let file = FileManager.default.temporaryDirectory.appendingPathComponent("aries-sound-\(name).wav")
      do {
        try AriesSoundModule.wav(samples, rate: rate).write(to: file, options: .atomic)
      } catch {
        return
      }
      var id: SystemSoundID = 0
      guard AudioServicesCreateSystemSoundID(file as CFURL, &id) == kAudioServicesNoError else { return }
      if let before = self.sounds.updateValue(id, forKey: name) {
        AudioServicesDisposeSystemSoundID(before)
      }
    }

    Function("play") { (name: String) in
      if let id = self.sounds[name] {
        AudioServicesPlaySystemSound(id)
      }
    }

    OnDestroy {
      for id in self.sounds.values {
        AudioServicesDisposeSystemSoundID(id)
      }
      self.sounds = [:]
    }
  }

  /// Mono 16-bit samples with the header that makes them a WAV.
  private static func wav(_ samples: Data, rate: Int) -> Data {
    var data = Data()
    func put<T: FixedWidthInteger>(_ value: T) {
      withUnsafeBytes(of: value.littleEndian) { data.append(contentsOf: $0) }
    }
    data.append(contentsOf: Array("RIFF".utf8))
    put(UInt32(36 + samples.count))
    data.append(contentsOf: Array("WAVEfmt ".utf8))
    put(UInt32(16))
    // PCM, one channel.
    put(UInt16(1))
    put(UInt16(1))
    put(UInt32(rate))
    put(UInt32(rate * 2))
    put(UInt16(2))
    put(UInt16(16))
    data.append(contentsOf: Array("data".utf8))
    put(UInt32(samples.count))
    data.append(samples)
    return data
  }
}
