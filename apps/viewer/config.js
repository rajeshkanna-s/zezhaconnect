// Public client configuration for ZEZHAconnect Viewer (safe to deploy on Netlify).
// Short-lived TURN credentials are generated server-side after host approval.
window.ZEZHA_CONFIG = {
  SIGNALING_URL: "wss://zezhaconnect-signal.zezhaconnect.workers.dev/ws",
  SUPABASE_URL: "https://cysqjtlpzencbcvbhpzw.supabase.co",
  SUPABASE_ANON_KEY: "sb_publishable_RY7FjiqkzZKmDuWJAXx2EQ_Ps0TR3dV",
  ICE_SERVERS: [
    { urls: "stun:stun.cloudflare.com:3478" },
    { urls: "stun:stun.l.google.com:19302" }
  ]
};
