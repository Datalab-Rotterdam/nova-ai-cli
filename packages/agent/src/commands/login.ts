import { NovaAIError } from "@datalabrotterdam/nova-sdk";
import { openBrowser, validateApiKey } from "../acp/auth-server.js";
import { credentialsPath, deleteCredentials, writeCredentials } from "../core/credentials.js";
import { finishDeviceSignIn, signOut, startDeviceSignIn, type DeviceCode } from "../core/nova-account.js";

export type LoginIo = {
  stdin: NodeJS.ReadStream;
  stdout: { write(chunk: string): unknown };
  stderr: { write(chunk: string): unknown };
};

/** Swappable in tests: opens the sign-in page, and waits between checks. */
export type LoginDeps = {
  openBrowser: (url: string) => void;
  sleep?: (ms: number) => Promise<void>;
};

const defaultIo = (): LoginIo => ({ stdin: process.stdin, stdout: process.stdout, stderr: process.stderr });

export const LOGIN_HELP = `Usage: nova-ai login [--no-browser | --api-key]

Signs nova-ai in with your Nova account. You confirm a short code on Nova's
sign-in page; your organization decides which models the CLI may use. The
sign-in is kept in ${"~"}/.nova-ai/credentials.json (readable only by you).

  (default)       Opens Nova's sign-in page in your browser
  --no-browser    Only shows the address and code, to open on any device
                  (for SSH sessions and editors that run this in a terminal)
  --api-key       Uses an API key instead (hidden input)
  piped stdin     Reads an API key from stdin, e.g.  echo "$KEY" | nova-ai login`;

/**
 * `nova-ai login`. Also the ACP "terminal" auth method: editors run
 * `<agent> login --no-browser` in a terminal for the user.
 */
export async function runLogin(
  args: string[],
  io: LoginIo = defaultIo(),
  deps: LoginDeps = { openBrowser },
): Promise<number> {
  const known = ["--no-browser", "--api-key", "--help", "-h"];
  const unknown = args.filter((arg) => !known.includes(arg));
  if (args.includes("--help") || args.includes("-h")) {
    io.stdout.write(`${LOGIN_HELP}\n`);
    return 0;
  }
  if (unknown.length) {
    io.stderr.write(`Unknown option: ${unknown[0]}\n\n${LOGIN_HELP}\n`);
    return 2;
  }

  if (!io.stdin.isTTY) {
    return storeKey((await readAll(io.stdin)).trim(), io);
  }
  if (args.includes("--api-key")) {
    return storeKey((await readHidden(io, "Nova API key: ")).trim(), io);
  }
  return signInWithNova(io, deps, { browser: !args.includes("--no-browser") });
}

async function signInWithNova(io: LoginIo, deps: LoginDeps, { browser }: { browser: boolean }): Promise<number> {
  let device: DeviceCode;
  try {
    device = await startDeviceSignIn();
  } catch (error) {
    io.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    return 1;
  }
  const page = device.verification_uri_complete ?? device.verification_uri;
  io.stdout.write(
    `To sign in, open ${device.verification_uri}\nand confirm this code: ${device.user_code}\n\n`,
  );
  if (browser) {
    try {
      deps.openBrowser(page);
      io.stdout.write("Opened the sign-in page in your browser. Waiting for you to confirm…\n");
    } catch {
      io.stdout.write("Waiting for you to confirm…\n");
    }
  } else {
    io.stdout.write("Waiting for you to confirm…\n");
  }
  try {
    const account = await finishDeviceSignIn(device, deps.sleep ? { sleep: deps.sleep } : {});
    const who = account.name ?? account.email;
    io.stdout.write(`Logged in${who ? ` as ${who}` : ""}. The sign-in is kept in ${credentialsPath()}.\n`);
    return 0;
  } catch (error) {
    io.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    return 1;
  }
}

export async function runLogout(io: Pick<LoginIo, "stdout"> = defaultIo()): Promise<number> {
  // Ends the Nova sign-in at Nova too, so the refresh token stops working everywhere.
  const signedOut = await signOut();
  const removed = deleteCredentials() || signedOut;
  io.stdout.write(
    removed ? (signedOut ? "Logged out of Nova.\n" : "Logged out: the stored API key was removed.\n") : "Not logged in.\n",
  );
  if (process.env.NOVA_API_KEY) {
    io.stdout.write("Note: NOVA_API_KEY is set in your environment and still logs you in.\n");
  }
  return 0;
}

async function storeKey(apiKey: string, io: LoginIo): Promise<number> {
  if (!apiKey) {
    io.stderr.write("No API key given.\n");
    return 1;
  }
  try {
    writeCredentials(await validateApiKey(apiKey));
  } catch (error) {
    io.stderr.write(
      error instanceof NovaAIError
        ? `Nova AI rejected this key (status ${error.status}): ${error.message}\n`
        : `Could not validate the key: ${error instanceof Error ? error.message : String(error)}\n`,
    );
    return 1;
  }
  io.stdout.write(`Logged in. The key is stored in ${credentialsPath()}.\n`);
  return 0;
}

async function readAll(stream: NodeJS.ReadStream): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of stream) chunks.push(Buffer.from(chunk));
  return Buffer.concat(chunks).toString("utf8");
}

/** Reads one line without echoing it (the key must not end up in scrollback). */
function readHidden(io: LoginIo, prompt: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const { stdin } = io;
    io.stdout.write(prompt);
    let value = "";
    const wasRaw = stdin.isRaw;
    stdin.setRawMode(true);
    stdin.resume();
    stdin.setEncoding("utf8");
    const finish = (error?: Error) => {
      stdin.setRawMode(wasRaw);
      stdin.pause();
      stdin.removeListener("data", onData);
      io.stdout.write("\n");
      if (error) reject(error);
      else resolve(value);
    };
    const onData = (chunk: string) => {
      for (const char of chunk) {
        if (char === "\r" || char === "\n") return finish();
        if (char === "\u0003") return finish(new Error("Login cancelled."));
        if (char === "\u007f" || char === "\b") value = value.slice(0, -1);
        else if (char >= " ") value += char;
      }
    };
    stdin.on("data", onData);
  });
}
