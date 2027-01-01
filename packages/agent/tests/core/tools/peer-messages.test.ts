import assert from "node:assert/strict";
import { rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, it } from "node:test";
import type { BackgroundToolApi } from "../../../src/core/background.js";
import {
  deliverPeerMessage,
  drainMailbox,
  encodePeerTarget,
  formatSentPeerMessage,
  MAILBOX_MAX_MESSAGES,
  parsePeerTarget,
  peekMailbox,
  truncatePeerText,
} from "../../../src/core/peer-messages.js";
import {
  readPeerMessagesTool,
  sendPeerMessageTool,
} from "../../../src/core/tools/peer-messages.js";
import { makeToolContext } from "./test-helpers.js";

const home = join(tmpdir(), `nova-peer-${Date.now()}-${process.pid}`);
process.env.NOVA_AI_HOME = home;

afterEach(() => {
  try {
    rmSync(join(home, "peer-mailboxes"), { recursive: true, force: true });
  } catch {
    // left from a parallel test is not a problem
  }
});

/** A background API that only reports the calling job's identity. */
function backgroundFor(jobId: string): BackgroundToolApi {
  return {
    startCommand: async () => {
      throw new Error("unused in this test");
    },
    startAgent: async () => {
      throw new Error("unused in this test");
    },
    list: () => [],
    output: async () => {
      throw new Error("unused in this test");
    },
    wait: async () => {
      throw new Error("unused in this test");
    },
    kill: async () => {
      throw new Error("unused in this test");
    },
    release: async () => {
      throw new Error("unused in this test");
    },
    jobId: () => jobId,
    jobTitle: () => "Migration spike",
  };
}

describe("peer message targets", () => {
  it("parses job and session targets", () => {
    assert.deepEqual(parsePeerTarget("job:j-1"), { kind: "job", id: "j-1" });
    assert.deepEqual(parsePeerTarget("session:s-1"), {
      kind: "session",
      id: "s-1",
    });
  });

  it("rejects bare ids", () => {
    assert.throws(() => parsePeerTarget("j-1"), /job:/);
    assert.throws(() => parsePeerTarget("mail:j-1"), /job:/);
  });

  it("round-trips through encode", () => {
    assert.equal(encodePeerTarget(parsePeerTarget("job:abc")), "job:abc");
  });
});

describe("peer mailboxes", () => {
  it("delivers and drains in order, clearing between reads", () => {
    const target = "job:worker";
    deliverPeerMessage(target, {
      from: "job:spike",
      text: "first",
      createdAt: "2026-01-01T00:00:00.000Z",
    });
    deliverPeerMessage(target, {
      from: "job:spike",
      text: "second",
      createdAt: "2026-01-01T00:00:01.000Z",
    });
    const first = drainMailbox(target);
    assert.equal(first.length, 2);
    assert.equal(first[0]?.text, "first");
    assert.equal(first[1]?.text, "second");
    assert.deepEqual(drainMailbox(target), []);
  });

  it("peeks without clearing", () => {
    const target = "session:main";
    deliverPeerMessage(target, {
      from: "job:spike",
      text: "hello",
      createdAt: "2026-01-01T00:00:00.000Z",
    });
    assert.equal(peekMailbox(target).length, 1);
    assert.equal(peekMailbox(target).length, 1);
  });

  it("keeps the newest messages when the mailbox fills", () => {
    const target = "job:busy";
    for (let index = 0; index < MAILBOX_MAX_MESSAGES + 10; index++) {
      deliverPeerMessage(target, {
        from: `job:sender-${index}`,
        text: `message ${index}`,
        createdAt: "2026-01-01T00:00:00.000Z",
      });
    }
    const messages = drainMailbox(target);
    assert.equal(messages.length, MAILBOX_MAX_MESSAGES);
    assert.equal(messages[0]?.text, "message 10");
    assert.equal(
      messages.at(-1)?.text,
      `message ${MAILBOX_MAX_MESSAGES + 9}`,
    );
  });

  it("truncates oversized text with a marker", () => {
    const text = truncatePeerText("a".repeat(70_000));
    assert.ok(text.length < 70_000);
    assert.match(text, /\[truncated/);
  });

  it("formats a delivery confirmation", () => {
    assert.match(
      formatSentPeerMessage({ to: "job:abc", id: 2 }),
      /Delivered to job:abc \(message id 2\)/,
    );
  });
});

describe("peer message tools", () => {
  it("sends to a job target and reports the delivery", async () => {
    const result = await sendPeerMessageTool.execute(
      makeToolContext({ background: backgroundFor("job-callable") }),
      { to: "job:worker-2", text: "status?", subject: "progress" },
    );
    assert.match("output" in result ? result.output : "", /Delivered to job:worker-2/);
    assert.equal(peekMailbox("job:worker-2").length, 1);
  });

  it("sends to a session target", async () => {
    const result = await sendPeerMessageTool.execute(
      makeToolContext({ background: backgroundFor("job-callable") }),
      { to: "session:main", text: "ping" },
    );
    assert.match("output" in result ? result.output : "", /Delivered to session:main/);
    assert.equal(peekMailbox("session:main").length, 1);
  });

  it("rejects missing to or text", async () => {
    const missing = await sendPeerMessageTool.execute(
      makeToolContext({ background: backgroundFor("job-callable") }),
      { text: "hi" },
    );
    assert.match("error" in missing ? missing.error : "", /'to'/);
    const empty = await sendPeerMessageTool.execute(
      makeToolContext({ background: backgroundFor("job-callable") }),
      { to: "job:abc", text: "" },
    );
    assert.match("error" in empty ? empty.error : "", /'text'/);
  });

  it("labels the sender with the job id and title", async () => {
    await sendPeerMessageTool.execute(
      makeToolContext({ background: backgroundFor("me-1") }),
      { to: "job:other", text: "hi" },
    );
    const message = peekMailbox("job:other")[0];
    assert.equal(message?.from, "job:me-1");
    assert.equal(message?.fromTitle, "Migration spike");
  });

  it("reads and clears the caller's own mailbox", async () => {
    deliverPeerMessage("job:reader", {
      from: "job:other",
      text: "take this",
      createdAt: "2026-01-01T00:00:00.000Z",
    });
    const result = await readPeerMessagesTool.execute(
      makeToolContext({ background: backgroundFor("reader") }),
      {},
    );
    assert.match("output" in result ? result.output : "", /take this/);
    assert.match("output" in result ? result.output : "", /from job:other/);
    assert.deepEqual(drainMailbox("job:reader"), []);
  });

  it("says so when the mailbox is empty", async () => {
    const result = await readPeerMessagesTool.execute(
      makeToolContext({ background: backgroundFor("quiet") }),
      {},
    );
    assert.match("output" in result ? result.output : "", /No peer messages/);
  });
});
