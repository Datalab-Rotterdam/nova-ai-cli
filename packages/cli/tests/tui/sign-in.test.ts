import assert from "node:assert/strict";
import test from "node:test";
import { signIn } from "../../src/tui/sign-in.js";

function run(done: Promise<void>) {
  const out: string[] = [];
  const opened: string[] = [];
  const result = signIn({
    out: { write: (chunk: string) => out.push(chunk) },
    start: async () => ({ url: "http://127.0.0.1:1/#token=t", done, close: async () => {} }),
    open: (url) => opened.push(url),
    frameMs: 1,
  });
  return { result, out, opened };
}

test("sign-in opens the page, shows the fallbacks and reports success", async () => {
  const { result, out, opened } = run(Promise.resolve());
  assert.equal(await result, true);
  const text = out.join("");
  assert.deepEqual(opened, ["http://127.0.0.1:1/#token=t"]);
  assert.match(text, /Connect your Nova AI account/);
  assert.match(text, /scopes=llm:call/);
  assert.match(text, /127\.0\.0\.1:1/);
  assert.match(text, /Connected\./);
  assert.ok(text.endsWith("\n"), "cursor is restored on its own line");
  assert.ok(text.includes("\u001b[?25h"), "cursor is shown again");
});

test("sign-in reports a failure with the way forward", async () => {
  const { result, out } = run(Promise.reject(new Error("Nova AI authentication timed out after 5 minutes.")));
  assert.equal(await result, false);
  const text = out.join("");
  assert.match(text, /timed out/);
  assert.match(text, /--no-browser/);
  assert.ok(text.includes("\u001b[?25h"));
});
