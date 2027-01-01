import { mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { novaHomeRoot, NOVA_DIR_MODE as DIR_MODE, NOVA_FILE_MODE as FILE_MODE } from "./nova-home.js";
import type { PeerMessage } from "./peer-messages.js";

/**
 * Live session registry for peer messaging, in the spirit of Claude Code's
 * cross-session messaging: a session that wants peer traffic binds an inbox,
 * registers itself in ~/.nova-ai/sessions-registry/, and other sessions on
 * this machine discover it with listPeerSessions and deliver to it with
 * sendSessionMessage. Delivery is a small JSON drop per message under the
 * receiver's inbox; when the received session's turn calls takePeerMessages
 * (or starts a new turn while idle) the agent reads them between tool rounds.
 *
 * Registration is advisory and short-lived: an entry carries a refresh stamp
 * and is considered gone after REGISTRY_STALE_MS without a refresh. This
 * avoids socket lifecycle management and still keeps the listing live:
 * a crashed session vanishes from the list rather than promising delivery.
 *
 * Remote sessions (other machines) are a placeholder, disabled: the
 * remote-transport.ts seam compiles and reports `unavailable` until a real
 * transport (relay service, SSH scatter/gather) lands. Nothing in the tools
 * exposes it while its enabled flag is false.
 */

export const REGISTRY_STALE_MS = 30_000;
export const REGISTRY_REFRESH_MS = 10_000;
/** Claude Code queues at most 50 accepted messages; we match that. */
export const INBOX_MAX_MESSAGES = 50;
/** Plain text only, far below Claude's ~1M serialized cap. */
export const INBOX_MESSAGE_MAX_CHARS = 64_000;
/** A sender that fires faster than this to one receiver is burst-throttled. */
export const BURST_WINDOW_MS = 30_000;
export const BURST_MAX_MESSAGES = 10;
/** Identical repeats within this window are dropped as a loop guard. */
export const REPEAT_WINDOW_MS = 20_000;
/** Claude Code expires an idle-notice subscription after 12 hours. */
export const NOTICE_TTL_MS = 12 * 60 * 60 * 1000;

export type InboundPolicy = "accept" | "hold" | "refuse";

export type SessionRegistryEntry = {
  sessionId: string;
  /** Human-friendly name used by @-mention style addressing. */
  name: string;
  cwd: string;
  title?: string;
  /** "session" (the foreground chat) or "job:<id>" (a background agent's). */
  kind: string;
  /** ISO stamp; the registrar refreshes it while alive. */
  refreshedAt: string;
  startedAt: string;
  pid: number;
};

export type PeerSession = Omit<SessionRegistryEntry, "refreshedAt" | "pid"> & {
  live: boolean;
};

export type QueuedPeerMessage = PeerMessage & {
  /** With an inbound `hold`, the message waits for the user to release it. */
  held: boolean;
  receivedAt: string;
  /** Session or job label of the sender, for replies. */
  fromName?: string;
  /** Set by sendSessionMessage when the sender asks for an idle notice. */
  notifyWhenIdle?: { requestedAt: string; replyTo: string };
};

function registryDir(): string {
  return join(novaHomeRoot(), "sessions-registry");
}

function inboxDir(sessionId: string): string {
  // Session ids are untrusted path material; the flat name keeps them inside
  // the inbox root (see sessions.ts's SESSION_ID_PATTERN).
  return join(novaHomeRoot(), "peer-inbox", sessionId.replace(/[^A-Za-z0-9_-]/g, "_"));
}

function registryFile(sessionId: string): string {
  return join(registryDir(), `${sessionId.replace(/[^A-Za-z0-9_-]/g, "_")}.json`);
}

function inboxFile(sessionId: string): string {
  return join(inboxDir(sessionId), "messages.json");
}

function nowIso(): string {
  return new Date().toISOString();
}

function isFiniteMs(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

function parseJsonFile<T>(path: string, validate: (value: unknown) => value is T): T | null {
  try {
    const parsed: unknown = JSON.parse(readFileSync(path, "utf8"));
    return validate(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function isEntry(value: unknown): value is SessionRegistryEntry {
  if (typeof value !== "object" || value === null) return false;
  const record = value as Record<string, unknown>;
  return (
    typeof record.sessionId === "string" &&
    typeof record.name === "string" &&
    typeof record.cwd === "string" &&
    typeof record.kind === "string" &&
    typeof record.refreshedAt === "string" &&
    typeof record.startedAt === "string" &&
    isFiniteMs(record.pid)
  );
}

function isQueuedMessage(value: unknown): value is QueuedPeerMessage {
  if (!isQueuedShape(value)) return false;
  const record = value as Record<string, unknown>;
  return typeof record.held === "boolean" && typeof record.receivedAt === "string";
}

function isQueuedShape(value: unknown): value is QueuedPeerMessage {
  if (typeof value !== "object" || value === null) return false;
  const record = value as Record<string, unknown>;
  return (
    typeof record.id === "number" &&
    typeof record.from === "string" &&
    typeof record.text === "string" &&
    typeof record.createdAt === "string"
  );
}

/** Registers (or refreshes) this session's entry; call while alive, every ~10s. */
export function registerSession(entry: Omit<SessionRegistryEntry, "refreshedAt">): void {
  mkdirSync(registryDir(), { recursive: true, mode: DIR_MODE });
  const record: SessionRegistryEntry = { ...entry, refreshedAt: nowIso() };
  try {
    writeFileSync(registryFile(entry.sessionId), JSON.stringify(record), {
      encoding: "utf8",
      mode: FILE_MODE,
    });
  } catch {
    // Registry is advisory; a failed write only makes the session undiscoverable.
  }
}

export function unregisterSession(sessionId: string): void {
  try {
    rmSync(registryFile(sessionId), { force: true });
  } catch {
    // Nothing to undo; the stale window covers it anyway.
  }
}

/** Live sessions on this machine, oldest registration first, stale ones dropped. */
export function listPeerSessions(excludeSessionId?: string): PeerSession[] {
  let files: string[];
  try {
    files = readdirSync(registryDir());
  } catch {
    return [];
  }
  const cutoff = Date.now() - REGISTRY_STALE_MS;
  const sessions: PeerSession[] = [];
  for (const file of files) {
    if (!file.endsWith(".json")) continue;
    const entry = parseJsonFile(join(registryDir(), file), isEntry);
    if (!entry) continue;
    const refreshedAtMs = Date.parse(entry.refreshedAt);
    if (!Number.isFinite(refreshedAtMs) || refreshedAtMs < cutoff) {
      // Stale: sweep it so the registry self-cleans, and skip it.
      unregisterSession(entry.sessionId);
      continue;
    }
    if (entry.sessionId === excludeSessionId) continue;
    sessions.push({
      sessionId: entry.sessionId,
      name: entry.name,
      cwd: entry.cwd,
      ...(entry.title ? { title: entry.title } : {}),
      kind: entry.kind,
      startedAt: entry.startedAt,
      live: true,
    });
  }
  sessions.sort((a, b) => a.startedAt.localeCompare(b.startedAt));
  return sessions;
}

export function isSessionLive(sessionId: string): boolean {
  return listPeerSessions().some((session) => session.sessionId === sessionId);
}

export type SendOutcome =
  | { delivered: true; queued: number }
  | { delivered: false; reason: string };

/**
 * Delivers one message into a target session's inbox. Honors the receiver's
 * inbound policy (accept/hold/refuse), the queue cap, and the anti-loop
 * guards (identical repeats, per-sender burst). The receiver reads on its
 * next round — or with an idle notify, right after its current turn ends.
 */
export function deliverPeerMessage(
  params: {
    fromSessionId: string;
    fromName?: string;
    fromLive: boolean;
    toSessionId: string;
    senderPolicy: InboundPolicy;
    text: string;
    subject?: string;
    notifyWhenIdle?: boolean;
  },
): SendOutcome {
  const receiver = readRegistryEntry(params.toSessionId);
  if (!receiver) {
    return { delivered: false, reason: `session ${params.toSessionId} is not live on this machine; try search_sessions or list_peer_sessions.` };
  }
  const policy = inboundPolicy(params.toSessionId);
  if (policy === "refuse") {
    return { delivered: false, reason: "the receiving session refuses peer messages (its inbound policy is 'refuse')." };
  }
  const held = policy === "hold" || params.senderPolicy === "refuse";
  const existing = readInbox(params.toSessionId);
  if (existing.length >= INBOX_MAX_MESSAGES) {
    return { delivered: false, reason: `the receiving session's inbox is full (${INBOX_MAX_MESSAGES} messages); batch your replies or wait for it to catch up.` };
  }
  // The guard compares against the sender's *live-registered id string*
  // (`session:<id>`), which is what queued messages record as `from`.
  const fromLabel = `session:${params.fromSessionId}`;
  const recentWindow = nowMs() - REPEAT_WINDOW_MS;
  if (existing.some((message) => message.from === fromLabel && message.text === params.text && Date.parse(message.receivedAt) >= recentWindow)) {
    return { delivered: false, reason: "an identical message was sent to this session moments ago; the repeat was dropped (loop guard)." };
  }
  const burstCutoff = nowMs() - BURST_WINDOW_MS;
  const recentFromSender = existing.filter((message) => message.from === fromLabel && Date.parse(message.receivedAt) >= burstCutoff);
  if (recentFromSender.length >= BURST_MAX_MESSAGES) {
    return { delivered: false, reason: `burst limit: ${BURST_MAX_MESSAGES} messages to this session in ${BURST_WINDOW_MS / 1000}s; batch the rest into one message.` };
  }
  const nextId = existing.length ? Math.max(...existing.map((message) => message.id)) + 1 : 1;
  const queued: QueuedPeerMessage = {
    id: nextId,
    from: `session:${params.fromSessionId}`,
    ...(params.fromName ? { fromName: params.fromName } : {}),
    ...(params.subject ? { subject: params.subject } : {}),
    text: params.text.slice(0, INBOX_MESSAGE_MAX_CHARS),
    createdAt: nowIso(),
    held,
    receivedAt: nowIso(),
    ...(params.notifyWhenIdle ? { notifyWhenIdle: { requestedAt: nowIso(), replyTo: `session:${params.fromSessionId}` } } : {}),
  };
  writeInbox(params.toSessionId, [...existing, queued]);
  return { delivered: true, queued: existing.length + 1 };
}

/** Delivered (not held) messages for this session, cleared on read. */
export function takePeerMessages(sessionId: string): QueuedPeerMessage[] {
  const inbox = readInbox(sessionId);
  const deliverable = inbox.filter((message) => !message.held);
  const remaining = inbox.filter((message) => message.held);
  if (deliverable.length) writeInbox(sessionId, remaining);
  return deliverable;
}

/** Held messages waiting for the user's approval, oldest first. */
export function heldPeerMessages(sessionId: string): QueuedPeerMessage[] {
  return readInbox(sessionId).filter((message) => message.held);
}

/** Releases (accepts) one held message; a denied one is dropped. */
export function resolveHeldPeerMessage(sessionId: string, messageId: number, approve: boolean): void {
  const inbox = readInbox(sessionId);
  const updated = inbox.flatMap((message) =>
    message.id === messageId ? (approve ? [{ ...message, held: false }] : []) : [message],
  );
  writeInbox(sessionId, updated);
}

export function setInboundPolicy(sessionId: string, policy: InboundPolicy): void {
  mkdirSync(inboxDir(sessionId), { recursive: true, mode: DIR_MODE });
  try {
    writeFileSync(join(inboxDir(sessionId), "inbound.json"), JSON.stringify({ policy } satisfies { policy: InboundPolicy }), {
      encoding: "utf8",
      mode: FILE_MODE,
    });
  } catch {
    // Consent is read fresh; a failed write keeps the current policy.
  }
}

export function inboundPolicy(sessionId: string): InboundPolicy {
  const read = parseJsonFile<{ policy: InboundPolicy }>(join(inboxDir(sessionId), "inbound.json"), (value): value is { policy: InboundPolicy } =>
    typeof value === "object" && value !== null &&
    ((value as { policy?: unknown }).policy === "accept" ||
      (value as { policy?: unknown }).policy === "hold" ||
      (value as { policy?: unknown }).policy === "refuse"),
  );
  return read?.policy ?? "accept";
}

/** Clears the idle-notice triggers owed to a reply target (singular). */
export function markIdleNoticeOwed(sessionId: string, replyTo: string): void {
  const inbox = readInbox(sessionId);
  let changed = false;
  const updated = inbox.filter((message) => {
    if (!message.notifyWhenIdle) return true;
    if (message.notifyWhenIdle.replyTo === replyTo) {
      changed = true;
      return false;
    }
    return true;
  });
  if (changed) writeInbox(sessionId, updated);
}

/**
 * Sends back the requested one-line idle notice to every session that asked
 * the calling session to say when it goes idle. Returns reply targets.
 */
export function collectIdleNotices(sessionId: string): Array<{ replyTo: string; text: string }> {
  const inbox = readInbox(sessionId);
  const notices = inbox.filter((message) => message.notifyWhenIdle);
  return notices.map((message) => ({
    replyTo: message.notifyWhenIdle!.replyTo,
    text: notifyText(message),
  }));
}

function notifyText(message: QueuedPeerMessage): string {
  return `idle notice from session ${message.notifyWhenIdle!.replyTo.replace("session:", "")}: it finished its turn (requested at ${message.notifyWhenIdle!.requestedAt}).`;
}

function wasIdleNotice(message: QueuedPeerMessage): boolean {
  return Boolean(message.notifyWhenIdle);
}

function nowMs(): number {
  return Date.now();
}

function readRegistryEntry(sessionId: string): SessionRegistryEntry | null {
  const entry = parseJsonFile(registryFile(sessionId), isEntry);
  if (!entry) return null;
  const refreshedAtMs = Date.parse(entry.refreshedAt);
  return Number.isFinite(refreshedAtMs) && refreshedAtMs >= Date.now() - REGISTRY_STALE_MS ? entry : null;
}

function readInbox(sessionId: string): QueuedPeerMessage[] {
  const messages = parseJsonFile(inboxFile(sessionId), (value): value is QueuedPeerMessage[] =>
    Array.isArray(value) && value.every(isQueuedMessage),
  );
  return messages ?? [];
}

function writeInbox(sessionId: string, messages: QueuedPeerMessage[]): void {
  mkdirSync(inboxDir(sessionId), { recursive: true, mode: DIR_MODE });
  try {
    writeFileSync(inboxFile(sessionId), JSON.stringify(messages), { encoding: "utf8", mode: FILE_MODE });
  } catch (error) {
    throw new Error(
      `Could not write the peer inbox of ${sessionId}: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}

/** A dead session's inbox sweep (housekeeping, not urgent). */
export function clearInbox(sessionId: string): void {
  try {
    rmSync(inboxDir(sessionId), { recursive: true, force: true });
  } catch {
    // Nothing urgent: the stale sweep handles it eventually.
  }
}
