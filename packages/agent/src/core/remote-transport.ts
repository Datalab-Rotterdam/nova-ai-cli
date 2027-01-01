import type { PeerSession, SendOutcome } from "./peer-session-registry.js";
import type { QueuedPeerMessage } from "./peer-session-registry.js";
import { REMOTE_UNAVAILABLE_REASON } from "./remote-unavailable-reason.js";
import { notImplementedUpstreamRemoteTransport } from "./remote-pending-upstream.js";
export { notImplementedUpstreamRemoteTransport };

/**
 * Remote session transport — seam for cross-machine peer messaging.
 *
 * The local registry (peer-session-registry.ts) only knows sessions on this
 * machine. Reaching sessions on other machines needs a transport that
 * authenticates both ends and carries consent across the wire; Claude Code
 * solves that through its own relay (Remote Control) and explicitly refuses
 * cross-machine outbound from sessions that never signed up for it.
 *
 * This seam is the narrow slot where that lands, so the tools and registry
 * code never grow a second notion of addressing: everything speaking
 * "peer to session X" goes through PeerTransport, and today the only
 * transport is the local file drop. Flip REMOTE_TRANSPORT_ENABLED (or wire a
 * real implementation) and the same tools become cross-machine.
 */

export const REMOTE_TRANSPORT_ENABLED = false;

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

/** The transport the rest of the code should use. */
export function activePeerTransports(): PeerTransport[] {
  return REMOTE_TRANSPORT_ENABLED
    ? [localTransport, notImplementedUpstreamRemoteTransport]
    : [localTransport];
}
