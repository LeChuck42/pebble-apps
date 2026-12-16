// Pebble has no timers. Paseo sends the handshake immediately, then schedules
// repeat hellos. Skip only those repeats and let the host enforce its deadline.
export function setInterval() { return null; }
export function clearInterval() {}
