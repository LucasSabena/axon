// Sliding session lifetime, shared by auth.ts (cookie/token) and sessions.ts
// (registry pruning) without pulling auth.ts's SESSION_SECRET requirement.
export const SESSION_TTL_S = 60 * 60 * 24 * 180;
export const SESSION_TTL_MS = SESSION_TTL_S * 1000;
