import assert from "node:assert/strict";
import { existsSync, readFileSync, rmSync, statSync } from "node:fs";
import { Readable } from "node:stream";
import { afterEach, beforeEach, describe, it } from "node:test";
import { runLogin, runLogout } from "../../src/commands/login.js";
import {
  credentialsPath,
  NOVA_ACCOUNT_KEY,
  readStoredCredentials,
  saveDefaultModel,
  writeCredentials,
} from "../../src/core/credentials.js";
import { accessToken, readAccount, SignInEndedError } from "../../src/core/nova-account.js";
import { accountFetch, createNovaClient } from "../../src/core/nova-client.js";

const jwt = (claims: Record<string, unknown>) => `e30.${Buffer.from(JSON.stringify(claims)).toString("base64url")}.sig`;

/** A fake nova-ai-auth behind globalThis.fetch: device codes, rotating refresh tokens, revocation. */
function fakeAuth() {
  const auth = {
    requests: [] as { path: string; params: URLSearchParams }[],
    pendingPolls: 1,
    deny: false,
    ended: false,
    issued: 0,
    refreshToken: "",
    lifetime: 300,
    async fetch(input: string | URL | Request, init?: RequestInit): Promise<Response> {
      const url = new URL(String(input));
      const params = new URLSearchParams(String(init?.body ?? ""));
      auth.requests.push({ path: url.pathname, params });
      const json = (body: unknown, status = 200) =>
        new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
      if (url.pathname === "/oauth/device_authorization") {
        return json({
          device_code: "device-1",
          user_code: "ABCD-EFGH",
          verification_uri: "https://platform.test/auth/device",
          verification_uri_complete: "https://platform.test/auth/device?user_code=ABCD-EFGH",
          expires_in: 600,
          interval: 5,
        });
      }
      if (url.pathname === "/oauth/revoke") return new Response(null, { status: 200 });
      const grant = params.get("grant_type");
      if (grant === "urn:ietf:params:oauth:grant-type:device_code") {
        if (auth.deny) return json({ error: "access_denied" }, 400);
        if (auth.pendingPolls-- > 0) return json({ error: "authorization_pending" }, 400);
      } else if (grant === "refresh_token") {
        if (auth.ended || params.get("refresh_token") !== auth.refreshToken) return json({ error: "invalid_grant" }, 400);
      }
      auth.issued += 1;
      auth.refreshToken = `refresh-${auth.issued}`;
      return json({
        // Like Nova's Auth: the person is named in the ID token only.
        access_token: jwt({ organization_id: "org-1", aud: "nova-cli", n: auth.issued }),
        ...(grant === "refresh_token" ? {} : { id_token: jwt({ email: "person@example.test", organization_id: "org-1" }) }),
        refresh_token: auth.refreshToken,
        expires_in: auth.lifetime,
      });
    },
  };
  return auth;
}

function ttyIo() {
  const out: string[] = [];
  const err: string[] = [];
  const stdin = Object.assign(Readable.from([]), { isTTY: true }) as unknown as NodeJS.ReadStream;
  return {
    io: { stdin, stdout: { write: (c: string) => out.push(c) }, stderr: { write: (c: string) => err.push(c) } },
    out,
    err,
  };
}

describe("Sign in with Nova (device flow)", () => {
  const previousFetch = globalThis.fetch;
  const previousAuthUrl = process.env.NOVA_AUTH_URL;
  let auth: ReturnType<typeof fakeAuth>;

  beforeEach(() => {
    rmSync(credentialsPath(), { force: true });
    rmSync(`${credentialsPath()}.lock`, { recursive: true, force: true });
    delete process.env.NOVA_API_KEY;
    process.env.NOVA_AUTH_URL = "https://auth.test/";
    auth = fakeAuth();
    globalThis.fetch = auth.fetch.bind(auth) as typeof fetch;
  });

  afterEach(() => {
    globalThis.fetch = previousFetch;
    if (previousAuthUrl === undefined) delete process.env.NOVA_AUTH_URL;
    else process.env.NOVA_AUTH_URL = previousAuthUrl;
  });

  async function login(args: string[] = []) {
    const { io, out, err } = ttyIo();
    const opened: string[] = [];
    const code = await runLogin(args, io, { openBrowser: (url) => opened.push(url), sleep: async () => {} });
    return { code, out: out.join(""), err: err.join(""), opened };
  }

  it("asks for the nova-cli service, shows the code, opens the page and stores the sign-in", async () => {
    const { code, out, opened } = await login();
    assert.equal(code, 0);
    const start = auth.requests[0]!;
    assert.equal(start.path, "/oauth/device_authorization");
    assert.equal(start.params.get("client_id"), "nova-ai-cli");
    assert.equal(start.params.get("audience"), "nova-cli");
    assert.match(start.params.get("scope")!, /offline_access/);
    assert.match(out, /ABCD-EFGH/);
    assert.match(out, /Logged in as person@example\.test/);
    assert.deepEqual(opened, ["https://platform.test/auth/device?user_code=ABCD-EFGH"]);
    // Polled once while pending, then got the tokens.
    assert.equal(auth.requests.filter((r) => r.path === "/oauth/token").length, 2);

    const account = readAccount()!;
    assert.equal(account.refresh_token, "refresh-1");
    assert.equal(account.organization_id, "org-1");
    assert.equal(readStoredCredentials()?.apiKey, NOVA_ACCOUNT_KEY);
    if (process.platform !== "win32") assert.equal(statSync(credentialsPath()).mode & 0o777, 0o600);
  });

  it("--no-browser only shows the address and code", async () => {
    const { code, out, opened } = await login(["--no-browser"]);
    assert.equal(code, 0);
    assert.deepEqual(opened, []);
    assert.match(out, /https:\/\/platform\.test\/auth\/device/);
  });

  it("an organization that does not allow the CLI refuses the sign-in in words", async () => {
    auth.deny = true;
    const { code, err } = await login();
    assert.equal(code, 1);
    assert.match(err, /does not let you use the Nova CLI/);
    assert.equal(readAccount(), null);
  });

  it("signing in replaces a stored API key, and keeps the model settings", async () => {
    writeCredentials({ apiKey: "old-key", defaultModel: "m1" });
    await login();
    const file = JSON.parse(readFileSync(credentialsPath(), "utf8"));
    assert.equal(file.apiKey, undefined);
    assert.equal(file.defaultModel, "m1");
    // Saving a setting keeps the sign-in; the marker is never written as a key.
    assert.equal(saveDefaultModel("m2"), true);
    const after = JSON.parse(readFileSync(credentialsPath(), "utf8"));
    assert.equal(after.apiKey, undefined);
    assert.equal(after.defaultModel, "m2");
    assert.equal(after.nova.refresh_token, "refresh-1");
  });

  it("renews an expiring token once for requests at the same time, rotating the refresh token", async () => {
    auth.lifetime = 10; // inside the early-renewal margin: the next request renews
    await login();
    auth.lifetime = 300;
    auth.requests.length = 0;
    const tokens = await Promise.all([accessToken(), accessToken(), accessToken()]);
    assert.equal(auth.requests.length, 1);
    assert.equal(auth.requests[0]!.params.get("grant_type"), "refresh_token");
    assert.equal(new Set(tokens).size, 1);
    assert.equal(readAccount()!.refresh_token, "refresh-2");
    // A fresh token is shared from the file without asking Auth again.
    await accessToken();
    assert.equal(auth.requests.length, 1);
    assert.equal(existsSync(`${credentialsPath()}.lock`), false);
  });

  it("an ended grant forgets the sign-in and asks to log in again", async () => {
    await login();
    auth.ended = true;
    await assert.rejects(accessToken({ rejected: readAccount()!.access_token }), SignInEndedError);
    assert.equal(readAccount(), null);
    assert.equal(readStoredCredentials(), null);
  });

  it("the client sends the account's token and renews once after a 401", async () => {
    await login();
    const first = readAccount()!.access_token!;
    const seen: string[] = [];
    const gateway = async (_input: string, init?: RequestInit) => {
      const token = new Headers(init?.headers).get("authorization")!.replace(/^Bearer /, "");
      seen.push(token);
      return new Response(JSON.stringify({ ok: token !== first }), { status: token === first ? 401 : 200 });
    };
    const response = await accountFetch(gateway)("https://gateway.test/v1/models");
    assert.equal(response.status, 200);
    assert.equal(seen[0], first);
    assert.notEqual(seen[1], first);
    assert.ok(createNovaClient(NOVA_ACCOUNT_KEY));
  });

  it("logout ends the grant at Auth and removes the sign-in", async () => {
    await login();
    const out: string[] = [];
    assert.equal(await runLogout({ stdout: { write: (c: string) => out.push(c) } }), 0);
    assert.match(out.join(""), /Logged out of Nova/);
    assert.equal(existsSync(credentialsPath()), false);
    const revoke = auth.requests.find((r) => r.path === "/oauth/revoke")!;
    assert.equal(revoke.params.get("token"), "refresh-1");
    assert.equal(revoke.params.get("client_id"), "nova-ai-cli");
  });
});
