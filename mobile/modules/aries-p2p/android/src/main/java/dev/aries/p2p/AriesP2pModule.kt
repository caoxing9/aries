package dev.aries.p2p

import expo.modules.kotlin.functions.Coroutine
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext

/** Peer to peer to a paired computer: crates/aries-p2p, its blocking `forward` on the IO threads. */
class AriesP2pModule : Module() {
  override fun definition() = ModuleDefinition {
    Name("AriesP2p")

    AsyncFunction("forward") Coroutine { id: String, relay: String?, ms: Int ->
      withContext(Dispatchers.IO) { AriesP2pNative.forward(id, relay, ms) }
    }

    Function("warm") { relay: String? -> AriesP2pNative.warm(relay) }

    Function("networkChanged") { AriesP2pNative.networkChanged() }
  }
}

/** crates/aries-p2p's JNI functions (`src/ffi.rs`, `ffi::android`). */
object AriesP2pNative {
  init {
    System.loadLibrary("aries_p2p")
  }

  /** `{"port": n}` or `{"error": "…"}`. Blocks until the computer is reached or `ms` pass. */
  @JvmStatic external fun forward(id: String, relay: String?, ms: Int): String

  @JvmStatic external fun warm(relay: String?)

  @JvmStatic external fun networkChanged()
}
