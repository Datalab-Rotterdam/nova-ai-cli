import type { PeerSession, SendOutcome } from "./peer-session-registry.js";
import type { QueuedPeerMessage } from "./peer-session-registry.js";

/**
 * Remote session transport — PLACEHOLDER, DISABLED.
 *
 * The local registry (peer-session-registry.ts) only knows sessions on this
 * machine. Reaching sessions on other machines needs a transport that
 * authenticates both ends and carries consent across the wire; Claude Code
 * solves that through its own relay (Remote Control) and explicitly refuses
 * cross-machine outbound from sessions that never signed up for it.
 *
 * This seam is the narrow slot where that lands, so the tools and registry
 * code above never grow a second notion of addressing: everything speaking
 * "peer to session X" goes through PeerTransport, and today the only
 * transport is the local file drop. Flip REMOTE_TRANSPORT_ENABLED (or wire a
 * real implementation) and the same tools become cross-machine.
 */

export const REMOTE_TRANSPORT_ENABLED = false;

export const REMOTE_UNAVAILABLE_REASON =
  "Remote sessions are not implemented yet: the transport seam exists but no cross-machine carrier ships in this build. Local sessions on this machine work today.";

export type RemotePeerMessage = QueuedPeerMessage & {
  /** Which machine the session runs on, once a transport provides it. */
  machine?: string;
};

export type PeerTransport = {
  readonly kind: "local" | "remote";
  sessions(excludeSessionId?: string): Promise<PeerSession[]>;
  deliver(params: {
    fromSessionId: string;
    fromName?: string;
    senderPolicy: "accept" | "hold" | "refuse";
    toSessionId: string;
    text: string;
    subject?: string;
  }): Promise<SendOutcome>;
  take(sessionId: string): Promise<QueuedPeerMessage[]>;
};

/** The shipping transport: the local file-drop registry. */
export const localTransport: PeerTransport = {
  kind: "local",
  sessions: async (excludeSessionId) => {
    // Synchronous core; promise-shaped so remote transports can slot in.
    return (await import("./peer-session-registry.js")).listPeerSessions(excludeSessionId);
  },
  deliver: async (params) => {
    const registry = await import("./peer-session-registry.js");
    return registry.deliverPeerMessage({
      fromSessionId: params.fromSessionId,
      fromName: params.fromName,
      fromLive: true,
      senderPolicy: params.senderPolicy,
      toSessionId: params.toSessionId,
      text: params.text,
      subject: params.subject,
    });
  },
  take: async (sessionId) => {
    return (await import("./peer-session-registry.js")).takePeerMessages(sessionId);
  },
};

/**
 * A no-op remote transport that every call reports as unavailable. Keeping
 * the object real (rather than a null check at call sites) means the tools
 * and future relay code share one shape and the door is a grep away.
 */
export const disabledRemoteTransport: PeerTransport = {
  kind: "remote",
  sessions: async () => [],
  deliver: async () => ({ delivered: false, reason: REMOTE_UNAVAILABLE_REASON }),
  take: async () => [],
};

/** The transport the rest of the code should use. */
export function activePeerTransports(): PeerTransport[] {
  return REMOTE_TRANSPORT_ENABLED
    ? [localTransport, disabledRemoteTransport]
    : [localTransport];
}
