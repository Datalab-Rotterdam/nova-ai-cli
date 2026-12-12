import { NovaAI, type NovaAIFetch } from "@datalabrotterdam/nova-sdk";
import { NOVA_ACCOUNT_KEY } from "./credentials.js";
import { accessToken } from "./nova-account.js";

type Fetch = NovaAIFetch;

const withToken = (init: RequestInit | undefined, token: string): RequestInit => {
  const headers = new Headers(init?.headers);
  headers.set("Authorization", `Bearer ${token}`);
  return { ...init, headers };
};

/**
 * A fetch for a Nova sign-in: asks for the access token on every request, so
 * long sessions keep working while tokens rotate, and after a 401 renews once
 * and retries (not when the body was a stream that cannot be sent twice).
 */
export function accountFetch(base: Fetch = (input, init) => fetch(input, init)): Fetch {
  return async (input, init) => {
    const token = await accessToken();
    const response = await base(input, withToken(init, token));
    if (response.status !== 401 || init?.body instanceof ReadableStream) return response;
    const renewed = await accessToken({ rejected: token }).catch(() => null);
    if (!renewed || renewed === token) return response;
    await response.body?.cancel();
    return base(input, withToken(init, renewed));
  };
}

/**
 * The one place Nova API clients are created. `NOVA_BASE_URL` points every
 * mode (TUI, headless, ACP) at another Nova gateway: self-hosted
 * installations and the end-to-end tests' fake server. For a Nova sign-in
 * (`NOVA_ACCOUNT_KEY`) the client sends the account's current access token.
 */
export function createNovaClient(apiKey: string): NovaAI {
  const baseUrl = process.env.NOVA_BASE_URL?.trim();
  return new NovaAI({
    apiKey,
    ...(apiKey === NOVA_ACCOUNT_KEY ? { fetch: accountFetch() } : {}),
    ...(baseUrl ? { baseUrl } : {}),
  });
}
