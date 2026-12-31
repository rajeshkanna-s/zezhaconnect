// Default signaling server URL for the Windows 64-bit host agent.
// Short-lived TURN credentials are delivered automatically after approval.
window.ZEZHA_AGENT_CONFIG = {
  SIGNALING_URL: "wss://zezhaconnect-signal.zezhaconnect.workers.dev/ws",
  ICE_SERVERS: [
    { urls: "stun:stun.cloudflare.com:3478" },
    { urls: "stun:stun.l.google.com:19302" }
  ]
};
