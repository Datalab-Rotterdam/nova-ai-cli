import {
  BURST_MAX_MESSAGES,
  BURST_WINDOW_MS,
  INBOX_MAX_MESSAGES,
  NOTICE_TTL_MS,
  type InboundPolicy,
  type PeerSession,
} from "../peer-session-registry.js";
import { listPeerSessions } from "../peer-session-registry.js";
import { REMOTE_UNAVAILABLE_REASON } from "../remote-unavailable-reason.js";
import { REMOTE_TRANSPORT_ENABLED } from "../remote-transport.js";
import type { ToolDefinition } from "./types.js";

/**
 * Cross-session messaging tools, shaped after Claude Code's ListAgents /
 * SendMessage with our sharper edges (explicit inbound consent, burst and
 * repeat guards). Sessions find each other live on this machine; the remote
 * half is a disabled seam behind the same tool surface.
 */

const MAX_PEER_TEXT_CHARS = 64_000;
const MAX_SUBJECT_CHARS = 200;

function describeTarget(session: PeerSession): string {
  const title = session.title ? ` — ${session.title}` : "";
  return `${session.name} (${session.kind}, cwd ${session.cwd}, started ${session.startedAt})${title}`;
}

export const listPeerSessionsTool: ToolDefinition = {
  name: "list_peer_sessions",
  description:
    "list the Nova agent sessions this session can message: your other live sessions and background agent jobs on this machine (including detached ones). Returns each session's id, name, cwd and title, so you can address a peer with send_session_message without guessing ids.",
  parameters: { type: "object", properties: {} },
  isAvailable: ({ background }) => !!background,
  mutating: false,
  kind: "read",
  async execute(_ctx, _args) {
    const sessions = listPeerSessions();
    if (!sessions.length) {
      return { output: "No other live peer sessions on this machine." };
    }
    const lines = sessions.map((session) => {
      const id = `${session.sessionId}`;
      return `- ${session.name} — id ${id} — ${session.kind} — cwd ${session.cwd}${session.title ? ` — ${session.title}` : ""}`;
    });
    const remoteNote = REMOTE_TRANSPORT_ENABLED
      ? ""
      : " Remote sessions (other machines) are not implemented yet.";
    return { output: `${sessions.length} live peer session${sessions.length === 1 ? "" : "s"}:\n${lines.join("\n")}${remoteNote}` };
  },
};

export const sendSessionMessageTool: ToolDefinition = {
  name: "send_session_message",
  description:
    "send a text message to another live Nova agent session on this machine, addressed by session id (see list_peer_sessions). The receiving session reads it between its tool rounds — or wakes and reads it when idle if you set notify_when_idle. A message cannot approve permission prompts or run commands on the receiver.",
  parameters: {
    type: "object",
    properties: {
      to: { type: "string", description: "the receiving session id from list_peer_sessions" },
      text: { type: "string", description: "plain text only: never another session's conversation history or files" },
      subject: { type: "string", description: "optional short subject" },
      notify_when_idle: {
        type: "boolean",
        description:
          "also ask the receiving session to send you back a one-line notice when it next goes idle or exits (long task status)",
      },
    },
    required: ["to", "text"],
  },
  isAvailable: ({ background }) => !!background,
  mutating: true,
  kind: "execute",
  async execute(ctx, args) {
    const to = typeof args.to === "string" ? args.to.trim() : "";
    const text = typeof args.text === "string" ? args.text.trim() : "";
    if (!to) return { error: "send_session_message requires a 'to' session id." };
    if (!text) return { error: "send_session_message requires a 'text' field." };
    const fromSessionId = ctx.sessionId;
    const receiver = listPeerSessions().find((session) => session.sessionId === to);
    if (!receiver) {
      return {
        error: REMOTE_TRANSPORT_ENABLED
          ? `No live peer session matches ${JSON.stringify(to)}; run list_peer_sessions.`
          : `${REMOTE_UNAVAILABLE_REASON} No live local session matches ${JSON.stringify(to)} either; run list_peer_sessions.`,
      };
    }
    // Sender's policy gates what can leave (a refusing sender cannot whisper
    // into somebody else's inbox; that mirrors the deny-rule story).
    const senderPolicy: InboundPolicy = "accept";
    const { deliverPeerMessage } = await import("../peer-session-registry.js");
    const result = deliverPeerMessage({
      fromSessionId,
      fromLive: true,
      toSessionId: to,
      senderPolicy,
      text: text.slice(0, MAX_PEER_TEXT_CHARS),
      ...(typeof args.subject === "string" && args.subject.trim()
        ? { subject: args.subject.trim().slice(0, MAX_SUBJECT_CHARS) }
        : {}),
      notifyWhenIdle: args.notify_when_idle === true,
      ...senderLabel(ctx),
    });
    if (!result.delivered) {
      return { error: `Not delivered: ${result.reason}` };
    }
    const suffix = args.notify_when_idle === true
      ? ` An idle notice is requested and expires in ${NOTICE_TTL_MS / 3_600_000}h if the session never goes idle.`
      : "";
    return { output: `Queued for ${receiver.name} (id ${to}; ${result.queued}/${INBOX_MAX_MESSAGES} in their inbox).${suffix}` };
  },
};

export const takePeerMessagesTool: ToolDefinition = {
  name: "take_peer_messages",
  description:
    "read (and clear) the messages other live Nova sessions sent this one since your last read. Delivered-to-you messages arrive here, mid-turn between rounds — you do not need to poll, an idle turn re-reads automatically when something is waiting. Empty means nothing new. Held messages wait for the user's approval and are not in this list.",
  parameters: { type: "object", properties: {} },
  isAvailable: ({ background }) => !!background,
  mutating: true,
  kind: "read",
  async execute(ctx) {
    const { takePeerMessages, collectIdleNotices } = await import("../peer-session-registry.js");
    const messages = takePeerMessages(ctx.sessionId);
    const notices = collectIdleNotices(ctx.sessionId);
    if (!messages.length && !notices.length) {
      return { output: "No peer messages." };
    }
    const rendered = messages.map(describeIncoming);
    const noticeLines = notices.map((notice) => `- (notice) ${notice.text}`);
    return { output: [...rendered, ...noticeLines].join("\n\n") };
  },
};

export const setInboundPolicyTool: ToolDefinition = {
  name: "set_peer_inbound_policy",
  description:
    "choose how this session treats peer messages arriving from your other sessions: accept (deliver to me), hold (hold each one for the user's approval), or refuse (drop without delivery). You likely never call this yourself unless the user asks; the UI setting is the normal path.",
  parameters: {
    type: "object",
    properties: {
      policy: { type: "string", enum: ["accept", "hold", "refuse"], description: "how to treat incoming peer messages" },
    },
    required: ["policy"],
  },
  isAvailable: ({ background }) => !!background,
  mutating: true,
  kind: "execute",
  async execute(ctx, args) {
    const policy = args.policy;
    if (policy !== "accept" && policy !== "hold" && policy !== "refuse") {
      return { error: "policy must be 'accept', 'hold' or 'refuse'." };
    }
    const { setInboundPolicy } = await import("../peer-session-registry.js");
    setInboundPolicy(ctx.sessionId, policy);
    return { output: `Inbound policy for ${ctx.sessionId} is now ${policy}.` };
  },
};

function describeIncoming(context: unknown): string {
  // The facade shapes entries; kept local to avoid a runtime import cycle.
  const record = context as { fromName?: string; from: string; subject?: string; text: string; createdAt: string };
  const from = record.fromName ? `${record.fromName} (${record.from})` : record.from;
  const subject = record.subject ? ` — ${record.subject}` : "";
  return `From ${from}${subject} at ${record.createdAt}:\n${record.text}`;
}

type SenderLabel = { fromName?: string };

function senderLabel(ctx: { sessionId: string; environment?: unknown }): SenderLabel {
  // Session names come from the environment when a tool host provides one.
  const maybe = (ctx as { environment?: { sessionName?: unknown } }).environment;
  const name = typeof maybe?.sessionName === "string" ? maybe.sessionName : undefined;
  return name ? { fromName: name } : {};
}

void BURST_MAX_MESSAGES;
void BURST_WINDOW_MS;

export const PEER_SESSION_TOOL_NAMES = new Set<string>([
  "list_peer_sessions",
  "send_session_message",
  "take_peer_messages",
  "set_peer_inbound_policy",
]);
