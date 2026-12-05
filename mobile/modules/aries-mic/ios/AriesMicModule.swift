import AVFoundation
import ExpoModulesCore

/// The microphone for dictation: its sound made 16 kHz mono 16-bit samples
/// and told (`audio`) as it is heard, each time with how loud every
/// twentieth of a second of it was.
public class AriesMicModule: Module {
  private static let rate = 16_000.0
  /// A twentieth of a second: what one bar of the composer's shows.
  private static let window = 800

  private let engine = AVAudioEngine()
  private var converter: AVAudioConverter?
  private var recording = false
  private let format = AVAudioFormat(
    commonFormat: .pcmFormatInt16, sampleRate: AriesMicModule.rate, channels: 1, interleaved: true)!

  public func definition() -> ModuleDefinition {
    Name("AriesMic")

    Events("audio")

    AsyncFunction("start") { (promise: Promise) in
      let begin: (Bool) -> Void = { allowed in
        DispatchQueue.main.async {
          guard allowed else {
            promise.reject("ERR_MIC_DENIED", "The microphone is not allowed: turn it on for Aries in Settings")
            return
          }
          do {
            try self.start()
            promise.resolve(nil)
          } catch {
            self.stop()
            promise.reject("ERR_MIC", error.localizedDescription)
          }
        }
      }
      if #available(iOS 17.0, *) {
        AVAudioApplication.requestRecordPermission(completionHandler: begin)
      } else {
        AVAudioSession.sharedInstance().requestRecordPermission(begin)
      }
    }

    Function("stop") {
      DispatchQueue.main.async { self.stop() }
    }

    OnDestroy {
      self.stop()
    }
  }

  private func start() throws {
    stop()
    let session = AVAudioSession.sharedInstance()
    // What plays (music, a video) stops while one dictates, and goes on after.
    try session.setCategory(.playAndRecord, mode: .default, options: [.defaultToSpeaker, .allowBluetooth])
    // The tap that says it listens, and the sound of the press still playing, are not cut by the recording.
    try? session.setAllowHapticsAndSystemSoundsDuringRecording(true)
    try session.setActive(true)
    let input = engine.inputNode
    let heard = input.outputFormat(forBus: 0)
    guard heard.sampleRate > 0, heard.channelCount > 0, let converter = AVAudioConverter(from: heard, to: format)
    else {
      throw NSError(
        domain: "AriesMic", code: 1, userInfo: [NSLocalizedDescriptionKey: "The microphone gives no sound"])
    }
    self.converter = converter
    input.installTap(onBus: 0, bufferSize: 1600, format: heard) { [weak self] buffer, _ in
      self?.tell(buffer)
    }
    engine.prepare()
    try engine.start()
    recording = true
  }

  private func stop() {
    guard recording || engine.isRunning else { return }
    recording = false
    engine.inputNode.removeTap(onBus: 0)
    engine.stop()
    converter = nil
    try? AVAudioSession.sharedInstance().setActive(false, options: .notifyOthersOnDeactivation)
  }

  /// A buffer from the microphone, at its own rate: told at 16 kHz.
  private func tell(_ buffer: AVAudioPCMBuffer) {
    guard recording, let converter = converter else { return }
    let ratio = AriesMicModule.rate / buffer.format.sampleRate
    let capacity = AVAudioFrameCount(Double(buffer.frameLength) * ratio) + 32
    guard let out = AVAudioPCMBuffer(pcmFormat: format, frameCapacity: capacity) else { return }
    var given = false
    var error: NSError?
    converter.convert(to: out, error: &error) { _, status in
      if given {
        status.pointee = .noDataNow
        return nil
      }
      given = true
      status.pointee = .haveData
      return buffer
    }
    let count = Int(out.frameLength)
    guard error == nil, count > 0, let samples = out.int16ChannelData?[0] else { return }
    var levels: [Double] = []
    var from = 0
    while from < count {
      let to = min(from + AriesMicModule.window, count)
      var squares = 0.0
      for i in from..<to {
        let sample = Double(samples[i]) / 32768.0
        squares += sample * sample
      }
      // As the Mac's composer has it (`pcm.ts`, `loudness`).
      levels.append(min(1, pow((squares / Double(to - from)).squareRoot() / 0.15, 0.6)))
      from = to
    }
    let audio = Data(bytes: samples, count: count * 2).base64EncodedString()
    sendEvent("audio", ["audio": audio, "levels": levels])
  }
}
