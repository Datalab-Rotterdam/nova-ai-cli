import type { ChatMessage } from "@datalabrotterdam/nova-sdk";
import type { QueuedPeerMessage } from "./peer-session-registry.js";

/**
 * Glue between the peer-session registry and the turn loop: shapes queued
 * peer text into model injectable messages and fires idle-notice replies.
 * Kept separate from the registry so the registry stays a pure store and the
 * turn-side conventions (redaction wording, notice formatting) live here.
 */

export function toInjectionMessages(messages: QueuedPeerMessage[]): ChatMessage[] {
  return messages.map((message) => ({
    role: "user" as const,
    content: injectedText(message),
  }));
}

/**
 * The received text is the message's body only; a peer's commands are plain
 * text and are never executed, matching Claude Code's inbound rules.
 */
function injectedText(message: QueuedPeerMessage): string {
  const name = message.fromName ?? message.from;
  return [
    `[Peer message from ${name}${message.subject ? ` — ${message.subject}` : ""}]`,
    message.text,
  ].join("\n");
}

/**
 * Sends the idle notices this session owes and drops them from our inbox.
 * Called when a turn ends (run-turn's onTurnEnd), which is Claude's
 * definition of idle in this design: the last turn finished, nothing queued.
 */
export async function sendIdleNotices(sessionId: string): Promise<void> {
  const registry = await import("./peer-session-registry.js");
  const notices = registry.collectIdleNotices(sessionId);
  if (!notices.length) return;
  for (const notice of notices) {
    const target = notice.replyTo.replace(/^session:/, "");
    if (!registry.isSessionLive(target)) continue;
    registry.deliverPeerMessage({
      fromSessionId: sessionId,
      fromLive: false,
      toSessionId: target,
      senderPolicy: "accept",
      text: notice.text,
      subject: "idle notice",
    });
    // One notice per request: clear the trigger so a later turn-end does not
    // re-send it (Claude Code drops the subscription instead).
    registry.markIdleNoticeOwed(sessionId, notice.replyTo);
  }
}

export function renderedNoticeText(notice: { text: string }): string {
  return notice.text;
}
