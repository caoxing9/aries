import ExpoModulesCore

/// Peer to peer to a paired computer: crates/aries-p2p's C functions
/// (`aries_p2p.h`), its blocking `forward` on a queue of its own.
public class AriesP2pModule: Module {
  private static let queue = DispatchQueue(label: "dev.aries.p2p", qos: .userInitiated, attributes: .concurrent)

  public func definition() -> ModuleDefinition {
    Name("AriesP2p")

    AsyncFunction("forward") { (id: String, relay: String?, ms: Int, promise: Promise) in
      AriesP2pModule.queue.async {
        let answer: UnsafeMutablePointer<CChar>? = id.withCString { idPtr in
          if let relay = relay {
            return relay.withCString { aries_p2p_forward(idPtr, $0, UInt32(clamping: ms)) }
          }
          return aries_p2p_forward(idPtr, nil, UInt32(clamping: ms))
        }
        guard let answer = answer else {
          promise.resolve("{\"error\":\"Peer to peer failed\"}")
          return
        }
        let json = String(cString: answer)
        aries_p2p_free(answer)
        promise.resolve(json)
      }
    }

    Function("warm") { (relay: String?) in
      if let relay = relay {
        relay.withCString { aries_p2p_warm($0) }
      } else {
        aries_p2p_warm(nil)
      }
    }

    Function("networkChanged") {
      aries_p2p_network_changed()
    }
  }
}
