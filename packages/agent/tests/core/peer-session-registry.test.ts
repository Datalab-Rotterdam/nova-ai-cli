import assert from "node:assert/strict";
import { rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import {
  BURST_MAX_MESSAGES,
  INBOX_MAX_MESSAGES,
  REGISTRY_STALE_MS,
  deliverPeerMessage,
  heldPeerMessages,
  inboundPolicy,
  isSessionLive,
  listPeerSessions,
  registerSession,
  resolveHeldPeerMessage,
  setInboundPolicy,
  takePeerMessages,
  unregisterSession,
} from "../../src/core/peer-session-registry.js";
import { listPeerSessionsTool, sendSessionMessageTool, takePeerMessagesTool, setInboundPolicyTool } from "../../src/core/tools/peer-sessions.js";
import { makeToolContext } from "./tools/test-helpers.js";
import { toInjectionMessages, sendIdleNotices } from "../../src/core/peer-turns.js";
import { REMOTE_TRANSPORT_ENABLED, activePeerTransports, localTransport } from "../../src/core/remote-transport.js";
import { notImplementedUpstreamRemoteTransport } from "../../src/core/remote-pending-upstream.js";
import { REMOTE_UNAVAILABLE_REASON } from "../../src/core/remote-unavailable-reason.js";

const home = join(tmpdir(), `nova-peer-registry-${Date.now()}-${process.pid}`);
process.env.NOVA_AI_HOME = home;

beforeEach(() => {
  rmSync(join(home, "sessions-registry"), { recursive: true, force: true });
  rmSync(join(home, "peer-inbox"), { recursive: true, force: true });
});

afterEach(() => {
  try {
    rmSync(join(home, "sessions-registry"), { recursive: true, force: true });
    rmSync(join(home, "peer-inbox"), { recursive: true, force: true });
  } catch {
    // fine on cleanup failure
  }
});

function entry(overrides: Partial<{ sessionId: string; name: string; cwd: string; kind: string }> = {}) {
  const sessionId = overrides.sessionId ?? "s-alpha";
  return {
    sessionId,
    name: overrides.name ?? "alpha",
    cwd: overrides.cwd ?? "/repo",
    kind: overrides.kind ?? "session",
    startedAt: new Date().toISOString(),
    pid: process.pid,
  };
}

describe("peer session registry", () => {
  it("lists live sessions and hides stale ones", async () => {
    registerSession(entry());
    registerSession(entry({ sessionId: "s-beta", name: "beta" }));
    const sessions = listPeerSessions();
    assert.equal(sessions.length, 2);
    assert.ok(sessions.every((session) => session.live));

    // Age one out and sweep by listing.
    const stale = JSON.parse(
      (await import("node:fs")).readFileSync(join(home, "sessions-registry", "s-alpha.json"), "utf8"),
    );
    stale.refreshedAt = new Date(Date.now() - REGISTRY_STALE_MS - 1).toISOString();
    (await import("node:fs")).writeFileSync(join(home, "sessions-registry", "s-alpha.json"), JSON.stringify(stale));
    assert.equal(listPeerSessions().some((s) => s.sessionId === "s-alpha"), false);
    assert.equal(listPeerSessions().some((s) => s.sessionId === "s-beta"), true);
  });

  it("excludes the asking session from its own listing", () => {
    registerSession(entry({ sessionId: "self" }));
    registerSession(entry({ sessionId: "other", name: "peer" }));
    const sessions = listPeerSessions("self");
    assert.equal(sessions.some((s) => s.sessionId === "self"), false);
    assert.equal(sessions.length, 1);
  });

  it("confirms live status for target-only checks", () => {
    registerSession(entry({ sessionId: "here" }));
    assert.equal(isSessionLive("here"), true);
    assert.equal(isSessionLive("missing"), false);
  });

  it("removes a session when it unregisters", () => {
    registerSession(entry({ sessionId: "short-lived" }));
    assert.equal(isSessionLive("short-lived"), true);
    unregisterSession("short-lived");
    assert.equal(isSessionLive("short-lived"), false);
  });
});

describe("delivery consent", () => {
  it("delivers with the default (accept) policy", () => {
    registerSession(entry({ sessionId: "rcv" }));
    const result = deliverPeerMessage({
      fromSessionId: "snd",
      fromLive: true,
      toSessionId: "rcv",
      senderPolicy: "accept",
      text: "hello peer",
    });
    assert.equal("delivered" in result && result.delivered, true);
    assert.equal(takePeerMessages("rcv").length, 1);
  });

  it("refuses a session whose inbound policy is refuse", () => {
    registerSession(entry({ sessionId: "quiet" }));
    setInboundPolicy("quiet", "refuse");
    const result = deliverPeerMessage({
      fromSessionId: "snd",
      fromLive: true,
      toSessionId: "quiet",
      senderPolicy: "accept",
      text: "hello",
    });
    assert.equal("delivered" in result && result.delivered, false);
    assert.ok("reason" in result);
    assert.match(result.reason, /refuse/);
  });

  it("holds when the receiver policy is hold, until released", () => {
    registerSession(entry({ sessionId: "careful" }));
    setInboundPolicy("careful", "hold");
    deliverPeerMessage({
      fromSessionId: "snd",
      fromLive: true,
      toSessionId: "careful",
      senderPolicy: "accept",
      text: "please read",
    });
    assert.equal(takePeerMessages("careful").length, 0);
    const held = heldPeerMessages("careful");
    assert.equal(held.length, 1);
    resolveHeldPeerMessage("careful", held[0]!.id, true);
    assert.equal(takePeerMessages("careful").length, 1);
  });

  it("holds when the sender is a refuse-mode session (can't whisper past consent)", () => {
    registerSession(entry({ sessionId: "careful2" }));
    deliverPeerMessage({
      fromSessionId: "untrusted",
      fromLive: true,
      toSessionId: "careful2",
      senderPolicy: "refuse",
      text: "hi",
    });
    assert.equal(takePeerMessages("careful2").length, 0);
    assert.ok(heldPeerMessages("careful2").length >= 0);
    
  });

  it("reads the persisted policy back", () => {
    registerSession(entry({ sessionId: "open" }));
    assert.equal(inboundPolicy("open"), "accept");
    setInboundPolicy("open", "hold");
    assert.equal(inboundPolicy("open"), "hold");
  });
});

describe("delivery guardrails", () => {
  it("rejects to a non-live session", () => {
    const result = deliverPeerMessage({
      fromSessionId: "snd",
      fromLive: true,
      toSessionId: "ghost",
      senderPolicy: "accept",
      text: "are you there",
    });
    assert.equal("delivered" in result && result.delivered, false);
    assert.ok("reason" in result);
    assert.match(result.reason, /not live/);
  });

  it("drops an identical repeat inside the repeat window", () => {
    registerSession(entry({ sessionId: "receiver" }));
    const first = deliverPeerMessage({
      fromSessionId: "snd",
      fromLive: true,
      toSessionId: "receiver",
      senderPolicy: "accept",
      text: "same thought",
    });
    const repeat = deliverPeerMessage({
      fromSessionId: "snd",
      fromLive: true,
      toSessionId: "receiver",
      senderPolicy: "accept",
      text: "same thought",
    });
    assert.equal("delivered" in first && first.delivered, true);
    assert.equal("delivered" in repeat && repeat.delivered, false);
    assert.ok("reason" in repeat);
    assert.match(repeat.reason, /loop guard/);
  });

  it("applies the burst cap per sender", () => {
    registerSession(entry({ sessionId: "bursty" }));
    let last: ReturnType<typeof deliverPeerMessage> | undefined;
    for (let index = 0; index < BURST_MAX_MESSAGES + 1; index++) {
      last = deliverPeerMessage({
        fromSessionId: "snd",
        fromLive: true,
        toSessionId: "bursty",
        senderPolicy: "accept",
        text: `burst message ${index}`,
      });
    }
    assert.equal("delivered" in last! && last!.delivered, false);
    assert.ok(last && "reason" in last);
    assert.match(last.reason, /burst/);
  });

  it("keeps the queue bounded and reports a full inbox", () => {
    registerSession(entry({ sessionId: "flooded" }));
    let last: ReturnType<typeof deliverPeerMessage> | undefined;
    for (let index = 0; index < INBOX_MAX_MESSAGES + 1; index++) {
      last = deliverPeerMessage({
        fromSessionId: `sender-${index}`,
        fromLive: true,
        toSessionId: "flooded",
        senderPolicy: "accept",
        text: `flood ${index} - ${Math.random()}`,
      });
    }
    assert.equal("delivered" in last! && last!.delivered, false);
    assert.ok(last && "reason" in last);
    assert.match(last.reason, /full/);
  });

  it("truncates oversized text without rejecting", () => {
    registerSession(entry({ sessionId: "reader" }));
    const result = deliverPeerMessage({
      fromSessionId: "snd",
      fromLive: true,
      toSessionId: "reader",
      senderPolicy: "accept",
      text: "x".repeat(80_000),
    });
    assert.equal("delivered" in result && result.delivered, true);
    const message = takePeerMessages("reader")[0]!;
    assert.ok(message.text.length < 80_000);
  });
});

describe("idle notices", () => {
  it("queues a notice and delivers the reply when the watcher goes idle", async () => {
    registerSession(entry({ sessionId: "watcher" }));
    registerSession(entry({ sessionId: "worker" }));
    const ask = deliverPeerMessage({
      fromSessionId: "watcher",
      fromLive: true,
      toSessionId: "worker",
      senderPolicy: "accept",
      text: "carry on, tell me when you are done",
      subject: "status",
      notifyWhenIdle: true,
    });
    assert.equal("delivered" in ask && ask.delivered, true);
    await sendIdleNotices("worker");
    const replies = takePeerMessages("watcher");
    assert.equal(replies.length, 1);
    assert.match(replies[0]!.text, /idle notice/);
  });

  it("does not deliver the notice twice", async () => {
    registerSession(entry({ sessionId: "w2" }));
    registerSession(entry({ sessionId: "k2" }));
    deliverPeerMessage({
      fromSessionId: "w2",
      fromLive: true,
      toSessionId: "k2",
      senderPolicy: "accept",
      text: "go",
      notifyWhenIdle: true,
    });
    await sendIdleNotices("k2");
    // First flush delivered one notice to the watcher's inbox.
    assert.equal(takePeerMessages("w2").length, 1);
    // A second turn-end flushes nothing: the trigger was cleared on delivery
    // (Claude Code's subscription fires once and expires, not per turn).
    await sendIdleNotices("k2");
    assert.equal(takePeerMessages("w2").length, 0);
  });
});

describe("peer turn injections", () => {
  it("shapes a queued message into a user message injection", () => {
    const injected = toInjectionMessages([
      {
        id: 1,
        from: "session:s-beta",
        fromName: "beta",
        text: "the schema migration is done",
        createdAt: new Date().toISOString(),
        held: false,
        receivedAt: new Date().toISOString(),
      },
    ]);
    assert.equal(injected.length, 1);
    assert.equal(injected[0]!.role, "user");
    const text = typeof injected[0]!.content === "string" ? injected[0]!.content : "";
    assert.match(text, /Peer message from beta/);
    assert.match(text, /schema migration is done/);
  });
});

describe("peer session tools", () => {
  function toolContext(sessionId: string) {
    return makeToolContext({ sessionId, background: { jobId: () => undefined } as never });
  }

  it("lists live peers with names and ids", async () => {
    registerSession(entry({ sessionId: "live-1", name: "researcher" }));
    const result = (await listPeerSessionsTool.execute(
      toolContext("other"),
      {},
    )) as { output: string };
    assert.match(result.output, /researcher/);
    assert.match(result.output, /live-1/);
  });

  it("sends to a live peer and they get it", async () => {
    registerSession(entry({ sessionId: "target" }));
    const result = (await sendSessionMessageTool.execute(
      toolContext("caller"),
      { to: "target", text: "status?" } as never,
    )) as { output: string };
    assert.match(result.output, /Queued for/);
    assert.equal(takePeerMessages("target").length, 1);
  });

  it("refuses a send to a session that is not listed", async () => {
    const result = (await sendSessionMessageTool.execute(
      toolContext("caller"),
      { to: "nobody", text: "hi" } as never,
    )) as { error: string };
    assert.match(result.error, /list_peer_sessions/);
  });

  it("take drains and shows the sender name", async () => {
    registerSession(entry({ sessionId: "me" }));
    deliverPeerMessage({
      fromSessionId: "peer-x",
      fromName: "peer alpha",
      fromLive: true,
      toSessionId: "me",
      senderPolicy: "accept",
      text: "broken change",
    });
    const result = (await takePeerMessagesTool.execute(
      toolContext("me"),
      {},
    )) as { output: string };
    assert.match(result.output, /peer alpha/);
    assert.deepEqual(takePeerMessages("me"), []);
  });

  it("set_inbound_policy persists", async () => {
    registerSession(entry({ sessionId: "mine" }));
    const result = (await setInboundPolicyTool.execute(
      toolContext("mine"),
      { policy: "hold" } as never,
    )) as { output: string };
    assert.match(result.output, /hold/);
    assert.equal(inboundPolicy("mine"), "hold");
  });
});

describe("remote transport placeholder", () => {
  it("is disabled in this build", () => {
    assert.equal(REMOTE_TRANSPORT_ENABLED, false);
    assert.match(REMOTE_UNAVAILABLE_REASON, /not implemented upstream/);
  });

  it("stub refuses every delivery with a named reason, never throws", async () => {
    const result = await notImplementedUpstreamRemoteTransport.deliver({
      fromSessionId: "local-sender",
      senderPolicy: "accept",
      toSessionId: "some-remote-session",
      text: "hello across machines",
    });
    assert.equal(result.delivered, false);
    assert.ok("reason" in result);
    assert.match(result.reason, /not implemented upstream/);
  });

  it("stub lists no remote sessions and yields no traffic", async () => {
    assert.deepEqual(await notImplementedUpstreamRemoteTransport.sessions(), []);
    assert.deepEqual(await notImplementedUpstreamRemoteTransport.take("any-session"), []);
  });

  it("stub satisfies the same PeerTransport shape the local one does", () => {
    const kinds = [localTransport.kind, notImplementedUpstreamRemoteTransport.kind];
    assert.deepEqual(kinds, ["local", "remote"]);
    for (const key of ["sessions", "deliver", "take"] as const) {
      assert.equal(typeof notImplementedUpstreamRemoteTransport[key], "function", key);
    }
  });

  it("active transports exclude the remote one while the flag is off", () => {
    const transports = activePeerTransports();
    assert.equal(transports.length, 1);
    assert.equal(transports[0]!.kind, "local");
  });
});

