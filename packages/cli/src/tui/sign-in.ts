import chalk from "chalk";
import { openBrowser, startAuthServer, type AuthServer } from "@datalabrotterdam/nova-ai-agent/acp/auth-server.js";
import { API_KEY_URL } from "@datalabrotterdam/nova-ai-agent/core/credentials.js";
import { ASSISTANT_MARKER, colors } from "./ink/theme.js";

const SPINNER = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"];
const SHOW_CURSOR = "\u001b[?25h";
const HIDE_CURSOR = "\u001b[?25l";

/** OSC 8 hyperlink: clickable label in terminals that support it, plain label elsewhere. */
const link = (url: string, label: string) => `\u001b]8;;${url}\u0007${label}\u001b]8;;\u0007`;

export type SignInDependencies = {
  out?: { write(chunk: string): unknown };
  start?: () => Promise<Pick<AuthServer, "url" | "done" | "close">>;
  open?: (url: string) => void;
  frameMs?: number;
};

/**
 * The guided browser sign-in shown on first run and by `nova-ai login` in a terminal:
 * one short screen, a spinner while the browser page is open, and a clear outcome.
 * Returns true once a key is stored.
 */
export async function signIn({
  out = process.stdout,
  start = startAuthServer,
  open = openBrowser,
  frameMs = 80,
}: SignInDependencies = {}): Promise<boolean> {
  const line = (text = "") => out.write(text ? `  ${text}\n` : "\n");
  const server = await start();

  line();
  line(`${colors.accent(ASSISTANT_MARKER)} ${chalk.bold("Nova AI")}`);
  line();
  line(chalk.bold("Connect your Nova AI account"));
  line(colors.muted("A sign-in page is opening in your browser. Paste your API key there"));
  line(colors.muted("and you're ready to go."));
  line();
  const label = (text: string) => colors.muted(text.padEnd(19));
  line(`${label("No key yet?")}${link(API_KEY_URL, colors.primary.underline("Create one in the Nova dashboard"))}`);
  line(`${label("Page didn't open?")}${colors.faint(server.url)}`);
  line(`${label("Terminal only?")}${colors.faint("Press Ctrl+C and run")} ${colors.code("nova-ai login --no-browser")}`);
  line();
  open(server.url);

  let frame = 0;
  const draw = () =>
    out.write(`\r  ${colors.primary(SPINNER[frame++ % SPINNER.length]!)} ${colors.muted("Waiting for you in the browser…")}`);
  const finish = (text: string) => out.write(`\r\u001b[2K  ${text}\n${SHOW_CURSOR}`);
  // Ctrl+C would otherwise leave the cursor hidden and the local server running.
  const cancel = () => {
    finish(colors.muted("Cancelled."));
    void server.close().finally(() => process.exit(130));
  };

  out.write(HIDE_CURSOR);
  draw();
  const timer = setInterval(draw, frameMs);
  process.once("SIGINT", cancel);
  try {
    await server.done;
    finish(`${colors.success("✓")} ${chalk.bold("Connected.")} ${colors.muted("Your key is stored on this computer.")}`);
    line();
    return true;
  } catch (error) {
    finish(`${colors.danger("✗")} ${error instanceof Error ? error.message : String(error)}`);
    line(colors.muted(`Try again with ${colors.code("nova-ai login")}, or ${colors.code("nova-ai login --no-browser")} to paste the key here.`));
    line();
    return false;
  } finally {
    clearInterval(timer);
    process.removeListener("SIGINT", cancel);
  }
}
