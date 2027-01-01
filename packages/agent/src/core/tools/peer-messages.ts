import {
  deliverPeerMessage,
  drainMailbox,
  encodePeerTarget,
  formatSentPeerMessage,
  parsePeerTarget,
  peekMailbox,
  truncatePeerText,
  type PeerMessage,
} from "../peer-messages.js";
import type { ToolDefinition } from "./types.js";

/**
 * Agent-to-agent messaging for background agents ("detached mode"): a running
 * background job can send a message to the session that started it, to another
 * background job by id, or to a whole session, so cooperating agents can
 * coordinate while they run instead of only at the handoff at the end.
 */

const MAX_PEER_TEXT_CHARS = 64_000;
const MAX_PEER_SUBJECT_CHARS = 200;

function senderId(jobId: string): string {
  return `job:${jobId}`;
}

function describeMessage(message: PeerMessage): string {
  const subject = message.subject ? ` — ${message.subject}` : "";
  const title = message.fromTitle ? ` (${message.fromTitle})` : "";
  return `#${message.id} from ${message.from}${title}${subject} at ${message.createdAt}:\n${message.text}`;
}

export const sendPeerMessageTool: ToolDefinition = {
  name: "send_peer_message",
  description:
    "send a message to another agent while it runs: the session that started you (`session:<sessionId>`), a background agent job (`job:<jobId>`), or another session. Use it to coordinate, ask a question, or hand over a result without waiting for the other agent's turn to end. Messages land in the peer's mailbox and arrive the next time it reads (or at its next turn).",
  parameters: {
    type: "object",
    properties: {
      to: {
        type: "string",
        description:
          "who receives the message: `job:<jobId>` for a background agent job, or `session:<sessionId>` for a session",
      },
      subject: {
        type: "string",
        description: "optional short subject, e.g. what you need from them",
      },
      text: { type: "string", description: "the message body" },
    },
    required: ["to", "text"],
  },
  isAvailable: ({ background }) => !!background,
  mutating: true,
  kind: "execute",
  async execute({ background }, args) {
    if (!background) {
      return { error: "Peer messaging requires a background agent job." };
    }
    const to = typeof args.to === "string" ? args.to.trim() : "";
    if (!to) {
      return {
        error: "send_peer_message requires a 'to' field (job:<id> or session:<id>).",
      };
    }
    const text = typeof args.text === "string" ? args.text.trim() : "";
    if (!text) {
      return { error: "send_peer_message requires a 'text' field." };
    }
    let target;
    try {
      target = parsePeerTarget(to);
    } catch (error) {
      return {
        error: error instanceof Error ? error.message : String(error),
      };
    }
    const subject =
      typeof args.subject === "string" && args.subject.trim()
        ? args.subject.trim().slice(0, MAX_PEER_SUBJECT_CHARS)
        : undefined;
    const fromJobId = background.jobId?.() ?? "";
    const sent = deliverPeerMessage(encodePeerTarget(target), {
      from: senderId(fromJobId),
      fromTitle: background.jobTitle?.() ?? undefined,
      ...(subject ? { subject } : {}),
      text: truncatePeerText(text.slice(0, MAX_PEER_TEXT_CHARS)),
      createdAt: new Date().toISOString(),
    });
    return {
      output: formatSentPeerMessage({
        to: encodePeerTarget(target),
        id: sent.id,
      }),
    };
  },
};

export const readPeerMessagesTool: ToolDefinition = {
  name: "read_peer_messages",
  description:
    "read (and clear) the messages other agents sent you while you ran. Call it when you need to see what a peer said, and again after you answered or acted on them. Empty means nothing new.",
  parameters: {
    type: "object",
    properties: {},
  },
  isAvailable: ({ background }) => !!background,
  mutating: true,
  kind: "read",
  async execute({ background }) {
    if (!background) {
      return { error: "Peer messaging requires a background agent job." };
    }
    const jobId = background.jobId?.() ?? "";
    if (!jobId) {
      return { error: "Peer messaging requires a background agent job." };
    }
    const messages = drainMailbox(`job:${jobId}`);
    if (messages.length === 0) {
      return { output: "No peer messages." };
    }
    return { output: messages.map(describeMessage).join("\n\n") };
  },
};

/** Renders undelivered mail for a job's summary (no clearing). */
export function formatUnreadPeerMessages(jobId: string): string {
  const messages = peekMailbox(`job:${jobId}`);
  if (messages.length === 0) return "";
  return `\n\nunread peer messages: ${
    messages.length
  } - read them with read_peer_messages.\n${messages
    .map((message) => `  #${message.id} from ${message.from}`)
    .join("\n")}`;
}

export const peerToolNames = new Set<string>([
  "send_peer_message",
  "read_peer_messages",
]);
