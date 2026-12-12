import { mkdirSync, rmSync, statSync } from "node:fs";
import { credentialsPath, readCredentialsFile, writeCredentialsFile } from "./credentials.js";

/**
 * "Sign in with Nova" for the CLI and the agent: the OAuth 2.0 device
 * authorization grant (RFC 8628) against nova-ai-auth. The terminal shows a
 * code, the person confirms it on Nova's page in any browser (this computer,
 * a phone, or the laptop in front of an SSH session), and the CLI signs in as
 * the `nova-ai-cli` client for the `nova-cli` service. The organization decides
 * who may use the CLI, which models it reaches and what it may spend.
 *
 * Tokens live in credentials.json next to the model settings, readable only by
 * the user: the refresh token, and the current access token so the TUI and an
 * editor's agent share it. Auth rotates the refresh token on every use, so
 * renewals across processes take a lock first.
 */

/** nova-ai-auth in production. `NOVA_AUTH_URL` points the CLI at another one. */
export const PRODUCTION_AUTH_URL = "https://auth.nova.datalabrotterdam.nl";
export const CLIENT_ID = "nova-ai-cli";
export const AUDIENCE = "nova-cli";
export const SCOPES = ["openid", "profile", "email", "offline_access", "llm:call", "models:read", "embeddings:create"];
const DEVICE_GRANT = "urn:ietf:params:oauth:grant-type:device_code";

/** Renew this long before the access token expires, so no request starts with one about to lapse. */
const EARLY_RENEWAL_MS = 30_000;
/** A renewal lock older than this belongs to a process that died. */
const STALE_LOCK_MS = 30_000;

export const authUrl = (): string => (process.env.NOVA_AUTH_URL?.trim() || PRODUCTION_AUTH_URL).replace(/\/$/, "");

/** The Nova sign-in as stored in credentials.json under `nova`. */
export type NovaAccount = {
  refresh_token: string;
  access_token?: string;
  /** Milliseconds since the epoch. */
  expires_at?: number;
  email?: string;
  name?: string;
  organization_id?: string;
};

/** The sign-in ended at Auth (signed out elsewhere, removed, the CLI switched off): only a new login helps. */
export class SignInEndedError extends Error {
  constructor(readonly code: string, description?: string) {
    super(description || "Your Nova sign-in has ended. Run `nova-ai login` to sign in again.");
    this.name = "SignInEndedError";
  }
}

type TokenResponse = { access_token: string; refresh_token: string; expires_in?: number; id_token?: string };

async function post(path: string, params: Record<string, string>): Promise<{ status: number; body: Record<string, unknown> }> {
  const response = await fetch(`${authUrl()}${path}`, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded", accept: "application/json" },
    body: new URLSearchParams({ client_id: CLIENT_ID, ...params }).toString(),
  });
  const body = (await response.json().catch(() => ({}))) as Record<string, unknown>;
  return { status: response.status, body };
}

const text = (value: unknown) => (typeof value === "string" && value ? value : undefined);

/**
 * Who signed in and for which organization, from a token's claims: shown after login and in `/status`.
 * The ID token names the person; the access token only the organization. Not verified; Gateway does that.
 */
export function tokenClaims(token: string): Pick<NovaAccount, "email" | "name" | "organization_id"> {
  try {
    const claims = JSON.parse(Buffer.from(token.split(".")[1] ?? "", "base64url").toString("utf8")) as Record<string, unknown>;
    return {
      ...(text(claims.email) ? { email: text(claims.email) } : {}),
      ...(text(claims.name) ?? text(claims.preferred_username) ? { name: text(claims.name) ?? text(claims.preferred_username) } : {}),
      ...(text(claims.organization_id) ? { organization_id: text(claims.organization_id) } : {}),
    };
  } catch {
    return {};
  }
}

function accountFrom(tokens: TokenResponse, previous?: NovaAccount): NovaAccount {
  const lifetime = typeof tokens.expires_in === "number" ? tokens.expires_in : 300;
  return {
    ...previous,
    ...tokenClaims(tokens.access_token),
    ...(tokens.id_token ? tokenClaims(tokens.id_token) : {}),
    refresh_token: tokens.refresh_token,
    access_token: tokens.access_token,
    expires_at: Date.now() + lifetime * 1000,
  };
}

function tokensFrom(body: Record<string, unknown>): TokenResponse {
  if (typeof body.access_token !== "string" || typeof body.refresh_token !== "string") {
    throw new Error("Nova's sign-in returned no refresh token.");
  }
  return {
    access_token: body.access_token,
    refresh_token: body.refresh_token,
    ...(typeof body.expires_in === "number" ? { expires_in: body.expires_in } : {}),
    ...(typeof body.id_token === "string" ? { id_token: body.id_token } : {}),
  };
}

export type DeviceCode = {
  device_code: string;
  user_code: string;
  verification_uri: string;
  verification_uri_complete?: string;
  expires_in: number;
  interval: number;
};

/** Step one: a code for the person to confirm on Nova's page. */
export async function startDeviceSignIn(): Promise<DeviceCode> {
  const { status, body } = await post("/oauth/device_authorization", { scope: SCOPES.join(" "), audience: AUDIENCE });
  if (status !== 200 || typeof body.device_code !== "string" || typeof body.user_code !== "string" || typeof body.verification_uri !== "string") {
    const reason = text(body.error_description) ?? text(body.error) ?? `HTTP ${status}`;
    throw new Error(`Nova could not start a sign-in: ${reason}`);
  }
  return {
    device_code: body.device_code,
    user_code: body.user_code,
    verification_uri: body.verification_uri,
    ...(text(body.verification_uri_complete) ? { verification_uri_complete: text(body.verification_uri_complete) } : {}),
    expires_in: typeof body.expires_in === "number" ? body.expires_in : 600,
    interval: typeof body.interval === "number" ? body.interval : 5,
  };
}

/**
 * Step two: waits until the person confirmed the code (or refused, or it
 * expired), then stores the sign-in. `sleep` is injectable for tests.
 */
export async function finishDeviceSignIn(
  device: DeviceCode,
  options: { sleep?: (ms: number) => Promise<void>; signal?: AbortSignal } = {},
): Promise<NovaAccount> {
  const sleep = options.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  let interval = device.interval * 1000;
  const deadline = Date.now() + device.expires_in * 1000;
  while (Date.now() < deadline) {
    await sleep(interval);
    options.signal?.throwIfAborted();
    const { status, body } = await post("/oauth/token", { grant_type: DEVICE_GRANT, device_code: device.device_code });
    if (status === 200) {
      const account = accountFrom(tokensFrom(body));
      storeAccount(account);
      return account;
    }
    const error = text(body.error);
    if (error === "authorization_pending") continue;
    if (error === "slow_down") {
      interval += 5000;
      continue;
    }
    if (error === "access_denied") {
      // Auth's description is generic here; the sign-in page already showed the reason.
      throw new SignInEndedError(error, "Signing in was cancelled, or your organization does not let you use the Nova CLI.");
    }
    if (error === "expired_token") break;
    throw new Error(`Nova did not sign you in: ${text(body.error_description) ?? error ?? `HTTP ${status}`}`);
  }
  throw new SignInEndedError("expired_token", "The sign-in code expired. Run `nova-ai login` again.");
}

/** The stored sign-in, or null when the CLI is not signed in with Nova. */
export function readAccount(): NovaAccount | null {
  const nova = readCredentialsFile().nova;
  if (!nova || typeof nova !== "object" || Array.isArray(nova)) return null;
  const account = nova as Record<string, unknown>;
  return typeof account.refresh_token === "string" && account.refresh_token ? (account as unknown as NovaAccount) : null;
}

/** Keeps the sign-in, and drops a stored API key: the Nova account replaces it. */
function storeAccount(account: NovaAccount): void {
  const { apiKey: _apiKey, ...rest } = readCredentialsFile();
  writeCredentialsFile({ ...rest, nova: account });
}

function forgetAccount(): void {
  const { nova: _nova, ...rest } = readCredentialsFile();
  writeCredentialsFile(rest);
}

const lockPath = () => `${credentialsPath()}.lock`;

/** Runs `work` while holding the renewal lock shared by every Nova CLI process of this user. */
async function withRenewalLock<T>(work: () => Promise<T>): Promise<T> {
  const path = lockPath();
  const deadline = Date.now() + STALE_LOCK_MS + 5_000;
  for (;;) {
    try {
      mkdirSync(path);
      break;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      try {
        if (Date.now() - statSync(path).mtimeMs > STALE_LOCK_MS) rmSync(path, { recursive: true, force: true });
      } catch {
        // Released meanwhile; try again.
      }
      if (Date.now() > deadline) throw new Error(`Another Nova process holds ${path}; remove it if no Nova process runs.`);
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
  }
  try {
    return await work();
  } finally {
    rmSync(path, { recursive: true, force: true });
  }
}

const fresh = (account: NovaAccount | null): account is NovaAccount & { access_token: string } =>
  !!account?.access_token && (account.expires_at ?? 0) - EARLY_RENEWAL_MS > Date.now();

let renewing: Promise<string> | null = null;

/**
 * The access token for the next request, renewed when it is about to expire.
 * `force` renews even a token that looks fresh, after Nova rejected `rejected`.
 */
export function accessToken(options: { rejected?: string } = {}): Promise<string> {
  const current = readAccount();
  if (!current) return Promise.reject(new SignInEndedError("not_signed_in", "Not signed in. Run `nova-ai login`."));
  if (fresh(current) && current.access_token !== options.rejected) return Promise.resolve(current.access_token);
  renewing ??= withRenewalLock(async () => {
    // Another process may have renewed while this one waited for the lock.
    const latest = readAccount();
    if (!latest) throw new SignInEndedError("not_signed_in", "Not signed in. Run `nova-ai login`.");
    if (fresh(latest) && latest.access_token !== options.rejected) return latest.access_token;
    const { status, body } = await post("/oauth/token", { grant_type: "refresh_token", refresh_token: latest.refresh_token });
    if (status !== 200) {
      const error = text(body.error) ?? `http_${status}`;
      if (error === "invalid_grant" || error === "access_denied" || error === "invalid_client") {
        forgetAccount();
        throw new SignInEndedError(error);
      }
      throw new Error(`Nova could not renew your sign-in: ${text(body.error_description) ?? error}`);
    }
    const account = accountFrom(tokensFrom(body), latest);
    storeAccount(account);
    return account.access_token!;
  }).finally(() => {
    renewing = null;
  });
  return renewing;
}

/** Signs the CLI out of Nova and ends the grant at Auth (best effort). */
export async function signOut(): Promise<boolean> {
  const account = readAccount();
  if (!account) return false;
  forgetAccount();
  await post("/oauth/revoke", { token: account.refresh_token, token_type_hint: "refresh_token" }).catch(() => undefined);
  return true;
}
