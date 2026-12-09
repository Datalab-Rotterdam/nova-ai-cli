#!/usr/bin/env node
import { MAIN_HELP, parseCli, parseTuiArgs, versionText } from "./cli.js";
import type { UpdateAvailable } from "./tui/state/types.js";

type UpdateCheck = { result: Promise<UpdateAvailable | null>; cancel(): void };

/** Starts the npm check alongside the command, only when a person is watching (stderr is a terminal). */
function startUpdateCheck(): UpdateCheck | null {
  if (!process.stderr.isTTY) return null;
  const abort = new AbortController();
  const result = import("./update-check.js")
    .then(({ checkForUpdate }) => checkForUpdate({ signal: abort.signal }))
    .catch(() => null);
  return { result, cancel: () => abort.abort() };
}

/**
 * Prints "Update available" to stderr after `-p` and `--version`. Waits for
 * the check only briefly and then cancels it, so it never holds up a script
 * or keeps the process alive.
 */
async function noticeUpdate(check: UpdateCheck, waitMs: number): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const update = await Promise.race([
    check.result,
    new Promise<null>((resolve) => {
      timer = setTimeout(() => resolve(null), waitMs);
    }),
  ]);
  clearTimeout(timer);
  check.cancel();
  if (!update) return;
  const { formatUpdateNotice } = await import("./update-check.js");
  process.stderr.write(`\n${formatUpdateNotice(update)}\n`);
}

/** Modes that may use the browser: keep its integration current, like Claude Code does. */
const BROWSER_MODES = new Set(["tui", "print", "acp", "web"]);

/** Returned by main() when the command ends the process itself, such as the browser host. */
const OWN_EXIT = -1;

async function main(): Promise<number> {
  if (process.argv[2] === "browser-host") {
    // Before anything else: browsers start the binary this way, with stdout as their channel.
    const { runBrowserHost } = await import("./browser-setup.js");
    await runBrowserHost(process.argv.slice(3));
    return OWN_EXIT;
  }
  const command = parseCli(process.argv.slice(2));
  if (BROWSER_MODES.has(command.mode)) {
    const { setUpBrowserInBackground } = await import("./browser-setup.js");
    setUpBrowserInBackground();
  }
  switch (command.mode) {
    case "error":
      process.stderr.write(`${command.message}\n\n${MAIN_HELP}\n`);
      return 2;
    case "help":
      process.stdout.write(`${MAIN_HELP}\n`);
      return 0;
    case "version": {
      const update = startUpdateCheck();
      process.stdout.write(`${versionText()}\n`);
      if (update) await noticeUpdate(update, 800);
      return 0;
    }
    case "acp": {
      if (command.args.length) {
        process.stderr.write(`--acp takes no other arguments (got ${command.args.join(" ")}).\n`);
        return 2;
      }
      const { default: runAcp } = await import("@datalabrotterdam/nova-ai-agent/acp/index.js");
      await runAcp();
      return 0;
    }
    case "print": {
      const update = startUpdateCheck();
      const { default: runHeadless } = await import("./headless/index.js");
      const code = await runHeadless(command.args);
      if (update) await noticeUpdate(update, 500);
      return code;
    }
    case "login": {
      // A plain `nova-ai login` in a terminal gets the guided screen; flags, pipes and editors keep runLogin.
      const guided = command.args.length === 0 && process.stdin.isTTY && process.stdout.isTTY;
      let code: number;
      if (guided) {
        code = (await (await import("./tui/sign-in.js")).signIn()) ? 0 : 1;
      } else {
        const { runLogin } = await import("@datalabrotterdam/nova-ai-agent/commands/login.js");
        code = await runLogin(command.args);
      }
      if (code === 0) {
        const { browserSetupDisabled, describeBrowserSetup, setUpBrowser } = await import("./browser-setup.js");
        if (!browserSetupDisabled()) {
          const { colors } = await import("./tui/ink/theme.js");
          await setUpBrowser().then(
            (result) => process.stderr.write(guided ? `  ${colors.faint(describeBrowserSetup(result))}\n\n` : `${describeBrowserSetup(result)}\n`),
            () => undefined,
          );
        }
      }
      return code;
    }
    case "logout": {
      const { runLogout } = await import("@datalabrotterdam/nova-ai-agent/commands/login.js");
      return runLogout(undefined, command.args);
    }
    case "tui": {
      let options;
      try {
        options = parseTuiArgs(command.args);
      } catch (error) {
        process.stderr.write(`${(error as Error).message}\n\n${MAIN_HELP}\n`);
        return 2;
      }
      if (!process.stdin.isTTY || !process.stdout.isTTY) {
        process.stderr.write(
          "nova-ai needs an interactive terminal. For scripts and pipes use `nova-ai -p \"<prompt>\"`, for editors `nova-ai --acp`.\n",
        );
        return 2;
      }
      const { default: runChat } = await import("./tui/index.js");
      return runChat(options);
    }
  }
}

main().then(
  (code) => {
    // --acp, the TUI and the browser host end the process themselves; others report a code.
    if (code !== OWN_EXIT) process.exitCode = code;
  },
  (err) => {
    console.error(err);
    process.exit(1);
  },
);
