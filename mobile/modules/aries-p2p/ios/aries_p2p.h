// What crates/aries-p2p (src/ffi.rs) gives the app, linked in as a static
// library the pod's build phase makes (../build-rust.sh).

#include <stdint.h>

/// `{"port": n}` or `{"error": "…"}`, once the computer whose endpoint is
/// `id` is reached through `relay` (NULL: n0's lookup) or `ms` passed.
/// Blocks: call it off the main thread. Free the answer with aries_p2p_free.
char *aries_p2p_forward(const char *id, const char *relay, uint32_t ms);
/// The endpoint on `relay` made now, in the background.
void aries_p2p_warm(const char *relay);
/// The phone's network changed.
void aries_p2p_network_changed(void);
void aries_p2p_free(char *text);
