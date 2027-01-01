import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { novaHomeRoot } from "./nova-home.js";

/**
 * Agent-to-agent messages for background jobs.
 *
 * A background agent ("detached mode") works on its own turn without a human
 * watching it. `send_peer_message` lets it reach the session that started it
 * or another background job by job id, so cooperating agents can coordinate,
 * ask each other questions and hand over results while they run. Messages are
 * stored in the Nova home (one mailbox file per peer), so they survive a
 * process restart, and every consumer clears its mailbox on read, which keeps
 * threads simple: send a message, expect it answered, read the answer once.
 */

export const PEER_MESSAGE_MAX_CHARS = 64_000;
export const MAILBOX_MAX_MESSAGES = 100;

export type PeerMessage = {
  /** Monotonic id within the mailbox. */
  id: number;
  /** `job:<jobId>` for a background job, `session:<sessionId>` for the session. */
  from: string;
  /** Optional label such as a job title, shown in UI. */
  fromTitle?: string;
  /** Free-form subject, for a thread's readers. */
  subject?: string;
  /** The message body. */
  text: string;
  createdAt: string;
};

export type SendPeerMessageParams = {
  /** `job:<jobId>` for a background job, `session:<sessionId>` for the session. */
  to: string;
  subject?: string;
  text: string;
};

export type SentPeerMessage = {
  to: string;
  id: number;
};

export type PeerMessagesResponse = {
  messages: PeerMessage[];
};

export type PeerTarget = {
  kind: "job" | "session";
  id: string;
};

function mailboxesDir(): string {
  return join(novaHomeRoot(), "peer-mailboxes");
}

function mailboxPath(target: string): string {
  return join(mailboxesDir(), `${encodeURIComponent(target)}.json`);
}

export function parsePeerTarget(raw: string): PeerTarget {
  const value = raw.trim();
  const sep = value.indexOf(":");
  if (sep === -1) {
    throw new Error(
      "send_peer_message needs `to` as `job:<jobId>` or `session:<sessionId>`.",
    );
  }
  const kind = value.slice(0, sep);
  const id = value.slice(sep + 1);
  if (kind === "job" && id.trim()) return { kind: "job", id: id.trim() };
  if (kind === "session" && id.trim())
    return { kind: "session", id: id.trim() };
  throw new Error(
    "send_peer_message needs `to` as `job:<jobId>` or `session:<sessionId>`.",
  );
}

export function encodePeerTarget(target: PeerTarget): string {
  return `${target.kind}:${target.id}`;
}

/**
 * Reads every message from a mailbox and clears it. The read is the delivery
 * acknowledgment: an agent that wants to react to a message must be able to
 * read it again itself, so it echoes what it needs instead.
 */
export function drainMailbox(target: string): PeerMessage[] {
  const path = mailboxPath(target);
  let messages: PeerMessage[] = [];
  try {
    const raw = readFileSync(path, "utf8");
    const parsed: unknown = JSON.parse(raw);
    if (Array.isArray(parsed)) {
      messages = parsed.filter(
        (entry): entry is PeerMessage => isPeerMessage(entry),
      );
    }
  } catch {
    // No mailbox yet, or an unreadable file: an empty mailbox is fine.
    return [];
  }
  try {
    writeFileSync(path, "[]", "utf8");
  } catch {
    // Losing the empty overwrite only risks a duplicate read; not fatal.
  }
  return messages;
}

export function peekMailbox(target: string): PeerMessage[] {
  try {
    const parsed: unknown = JSON.parse(readFileSync(mailboxPath(target), "utf8"));
    return Array.isArray(parsed)
      ? parsed.filter((entry): entry is PeerMessage => isPeerMessage(entry))
      : [];
  } catch {
    return [];
  }
}

/**
 * Delivers a message to a mailbox, preserving per-peer ordering and bounding
 * the file: the oldest messages drop when the cap is hit, and a full mailbox
 * is a normal outcome (the sender sees the drop), not an error.
 */
export function deliverPeerMessage(
  target: string,
  message: Omit<PeerMessage, "id">,
): SentPeerMessage {
  const path = mailboxPath(target);
  let messages: PeerMessage[] = [];
  try {
    const parsed: unknown = JSON.parse(readFileSync(path, "utf8"));
    if (Array.isArray(parsed)) {
      messages = parsed.filter((entry): entry is PeerMessage =>
        isPeerMessage(entry),
      );
    }
  } catch {
    // No mailbox yet: start one.
  }
  const nextId =
    messages.length > 0
      ? Math.max(...messages.map((entry) => entry.id)) + 1
      : 1;
  const record: PeerMessage = { ...message, id: nextId };
  messages.push(record);
  if (messages.length > MAILBOX_MAX_MESSAGES) {
    messages = messages.slice(-MAILBOX_MAX_MESSAGES);
  }
  mkdirSync(mailboxesDir(), { recursive: true });
  try {
    writeFileSync(path, JSON.stringify(messages, null, 2), "utf8");
  } catch (error) {
    throw new Error(
      `Could not write the peer mailbox for ${target}: ${
        error instanceof Error ? error.message : String(error)
      }`,
    );
  }
  return { to: target, id: record.id };
}

/** Senders never see the mailbox directly; they get a written confirmation. */
export function formatSentPeerMessage(sent: SentPeerMessage): string {
  return `Delivered to ${sent.to} (message id ${sent.id}).`;
}

export function truncatePeerText(text: string): string {
  return text.length <= PEER_MESSAGE_MAX_CHARS
    ? text
    : `${text.slice(0, PEER_MESSAGE_MAX_CHARS)}\n[truncated at ${PEER_MESSAGE_MAX_CHARS} characters]`;
}

function isPeerMessage(value: unknown): value is PeerMessage {
  if (typeof value !== "object" || value === null) return false;
  const record = value as Record<string, unknown>;
  return (
    typeof record.id === "number" &&
    typeof record.from === "string" &&
    typeof record.text === "string" &&
    typeof record.createdAt === "string"
  );
}
