import { randomBytes } from 'node:crypto';
import {
  generateAuthenticationOptions,
  generateRegistrationOptions,
  verifyAuthenticationResponse,
  verifyRegistrationResponse,
} from '@simplewebauthn/server';
import type { AuthenticationResponseJSON, AuthenticatorTransportFuture, RegistrationResponseJSON } from '@simplewebauthn/server';
import { isoBase64URL } from '@simplewebauthn/server/helpers';

// ---------- Passkeys (WebAuthn) ----------
// Llaves de acceso del celular (huella/cara), de la compu (Windows Hello,
// Touch ID) o de un gestor (Bitwarden, 1Password). Always require user
// verification, so a passkey is already two factors: the device plus the
// biometric/PIN. A passkey login therefore skips password and TOTP.
//
// Credentials are bound to the hostname they were created on (rpID). The
// expected origin comes from the request, but the browser signs over its own
// origin and the stored rpID must match, so a forged Host header cannot make a
// foreign assertion valid.

export interface StoredPasskey {
  id: string;            // credential id, base64url
  publicKey: string;     // COSE public key, base64url
  counter: number;
  transports?: AuthenticatorTransportFuture[];
  rpID: string;
  name: string;
  created: number;
  lastUsed?: number;
  backedUp?: boolean;
}

export interface RelyingParty { rpID: string; origin: string }

/** Public origin behind cloudflared/Tailscale, matching browser-security.ts requestOriginAllowed(). */
export function relyingParty(request: Request): RelyingParty | null {
  try {
    const url = new URL(request.url);
    const forwarded = request.headers.get('x-forwarded-proto')?.split(',')[0]?.trim();
    const scheme = forwarded === 'http' || forwarded === 'https' ? forwarded + ':' : url.protocol;
    const host = request.headers.get('host') || url.host;
    const origin = new URL(`${scheme}//${host}`);
    // WebAuthn only runs in secure contexts and never on bare IP addresses.
    if (origin.protocol !== 'https:' && origin.hostname !== 'localhost') return null;
    if (/^\d+\.\d+\.\d+\.\d+$/.test(origin.hostname) || origin.hostname.includes(':')) return null;
    return { rpID: origin.hostname, origin: origin.origin };
  } catch { return null; }
}

interface Pending { challenge: string; rp: RelyingParty; kind: 'register' | 'login'; expires: number; name?: string }

export class PasskeyChallenges {
  private entries = new Map<string, Pending>();
  constructor(private ttlMs = 5 * 60_000, private limit = 500) {}
  put(item: Omit<Pending, 'expires'>): string {
    const now = Date.now();
    for (const [id, p] of this.entries) if (p.expires <= now) this.entries.delete(id);
    if (this.entries.size >= this.limit) this.entries.delete(this.entries.keys().next().value!);
    const id = randomBytes(24).toString('hex');
    this.entries.set(id, { ...item, expires: now + this.ttlMs });
    return id;
  }
  /** Single use: the entry is gone whether or not verification succeeds. */
  take(id: unknown, kind: Pending['kind']): Pending | null {
    if (typeof id !== 'string' || !/^[a-f0-9]{48}$/.test(id)) return null;
    const item = this.entries.get(id);
    this.entries.delete(id);
    return item && item.kind === kind && item.expires > Date.now() ? item : null;
  }
}

const userHandle = (username: string) => new TextEncoder().encode(`axon:${username}`);

export async function registrationOptions(rp: RelyingParty, username: string, existing: StoredPasskey[]) {
  return generateRegistrationOptions({
    rpName: 'AXON',
    rpID: rp.rpID,
    userName: username,
    userDisplayName: `${username} · AXON`,
    userID: userHandle(username),
    attestationType: 'none',
    excludeCredentials: existing.filter(p => p.rpID === rp.rpID).map(p => ({ id: p.id, transports: p.transports })),
    authenticatorSelection: { residentKey: 'required', userVerification: 'required' },
  });
}

export async function verifyRegistration(pending: Pending, response: RegistrationResponseJSON, name: string): Promise<StoredPasskey | null> {
  const result = await verifyRegistrationResponse({
    response,
    expectedChallenge: pending.challenge,
    expectedOrigin: pending.rp.origin,
    expectedRPID: pending.rp.rpID,
    requireUserVerification: true,
  }).catch(() => null);
  if (!result?.verified || !result.registrationInfo) return null;
  const { credential, credentialBackedUp } = result.registrationInfo;
  return {
    id: credential.id,
    publicKey: isoBase64URL.fromBuffer(credential.publicKey),
    counter: credential.counter,
    transports: credential.transports,
    rpID: pending.rp.rpID,
    name,
    created: Date.now(),
    backedUp: credentialBackedUp,
  };
}

export async function authenticationOptions(rp: RelyingParty) {
  // Empty allowCredentials → discoverable credentials: the device offers its
  // own AXON passkeys without the user typing a username.
  return generateAuthenticationOptions({ rpID: rp.rpID, userVerification: 'required', allowCredentials: [] });
}

/** Returns the new signature counter on success. */
export async function verifyAuthentication(pending: Pending, response: AuthenticationResponseJSON, passkey: StoredPasskey): Promise<number | null> {
  if (passkey.rpID !== pending.rp.rpID) return null;
  const result = await verifyAuthenticationResponse({
    response,
    expectedChallenge: pending.challenge,
    expectedOrigin: pending.rp.origin,
    expectedRPID: pending.rp.rpID,
    requireUserVerification: true,
    credential: { id: passkey.id, publicKey: isoBase64URL.toBuffer(passkey.publicKey), counter: passkey.counter, transports: passkey.transports },
  }).catch(() => null);
  return result?.verified ? result.authenticationInfo.newCounter : null;
}

export function cleanPasskeyName(value: unknown, fallback: string): string {
  const name = typeof value === 'string' ? value.replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, 60) : '';
  return name || fallback;
}

/** Best-effort device label from the user agent, used when no name is given. */
export function deviceLabel(ua: string): string {
  if (/iPhone|iPad/.test(ua)) return 'iPhone / iPad';
  if (/Android/.test(ua)) return 'Celular Android';
  if (/Macintosh/.test(ua)) return 'Mac';
  if (/Windows/.test(ua)) return 'Windows';
  if (/Linux/.test(ua)) return 'Linux';
  return 'Llave de acceso';
}
