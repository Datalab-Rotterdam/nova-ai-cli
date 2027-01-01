import type { PeerSession, SendOutcome } from "./peer-session-registry.js";
import type { QueuedPeerMessage } from "./peer-session-registry.js";
import type { PeerTransport } from "./remote-transport.js";
import { REMOTE_UNAVAILABLE_REASON } from "./remote-unavailable-reason.js";

/**
 * `notImplementedUpstreamRemoteTransport` — the remote (cross-machine)
 * half of peer messaging, hardcoded to report that upstream support does
 * not exist yet.
 *
 * WHY A HARDCODED STUB INSTEAD OF A REAL TRANSPORT
 *
 * Cross-machine delivery needs things the local file transport never had:
 *
 * 1. **A carrier with end-to-end identity.** The local transport relies on
 *    the operating system confining `~/.nova-ai` to one user (mode 0700
 *    dirs, 0600 files). Over a network there is no such guarantee: the
 *    transport must authenticate *both* the sender and the receiver to a
 *    namespace the receiver trusts. Claude Code does this through its own
 *    relay (Remote Control) precisely because ad-hoc P2P (direct sockets to
 *    a foreign hostname, mesh hops, mail slots) cannot carry consent.
 *
 * 2. **Consent across the wire.** Locally, `inbound.json` on the receiving
 *    machine enforces accept/hold/refuse. Remotely, the receiver may not be
 *    running (its machine may be asleep, its agent may be between turns),
 *    and there is no UI to approve a held message. The transport must carry
 *    both the message *and* the receiving session's policy answer back.
 *
 * 3. **Addressing that outlives processes.** A remote target is
 *    `machine/<sessionId>`, and the same session id could exist on two
 *    machines (a laptop and a CI box may both have produced one). The
 *    carrier must define a canonical machine namespace and disambiguate.
 *
 * 4. **An at-rest story for offline peers.** A local target not listening
 *    right now simply does not appear in the listing. A remote target whose
 *    machine is down must still be representable ("queued for when it
 *    reconnects") or explicitly refused — silently buffering was not
 *    chosen because it hides failures from the sender.
 *
 * WHAT A REAL IMPLEMENTATION MUST RETURN
 *
 * The object satisfies `PeerTransport`, so the contract is the three
 * methods. `deliver` returns `SendOutcome`:
 *
 * - `{ delivered: true, queued: N }` only when the receiving machine's
 *   transport accepted the message into its inbound queue under the
 *   receiver's current policy (i.e. it will be subject to that session's
 *   accept/hold/refuse on arrival, exactly like a local message).
 *
 * - `{ delivered: false, reason: "…" }` for every refusal, and the reason
 *   must be specific enough for the sending model to act on it. The
 *   reasons the local transport already returns are the template:
 *   "not live on this machine" → "machine unreachable / session not
 *   registered upstream", "inbox full" → "the remote inbox queue is
 *   full; batch or wait", "inbound policy is 'refuse'" → the remote
 *   session's policy refused, honoured across the wire, never bypassed.
 *   Something like `REMOTE_UNAVAILABLE_REASON` is the right shape for a
 *   transport that exists but has no carrier yet.
 *
 * `sessions()` returns `PeerSession[]` — machines' sessions that are
 * currently reachable (or explicitly `live: false` if the carrier keeps
 * last-known state). `take()` returns `QueuedPeerMessage[]` and must
 * observe the same drain-on-read rule as the local inbox, or the loop
 * guards and one-shot idle notices in `peer-turns.ts` lose their meaning.
 *
 * WHY IT IS A REAL OBJECT AND NOT A NULL CHECK
 *
 * Keeping the transport shaped (a `PeerTransport` satisfying the interface,
 * whose every method refuses) means the tools layer in `tools/peer-sessions.ts`
 * needs no branching today, the seam can be flipped by exporting one value
 * differently, and a grep for "not implemented upstream" lands here.
 */

/** Every call reports the same thing: this transport does not exist yet. */
export const notImplementedUpstreamRemoteTransport: PeerTransport = {
  kind: "remote",

  sessions: async (): Promise<PeerSession[]> => {
    // Nothing to list: no carrier means no reachability data. Returning an
    // empty array (rather than throwing) keeps callers that merge local and
    // remote listings correct: a remote section that is simply absent.
    return [];
  },

  deliver: async (): Promise<SendOutcome> => {
    return {
      delivered: false,
      // The message a caller shows its model must say *why without a ETA*:
      // shipping this needs an upstream carrier, which is not a bug report
      // but a design decision nobody has signed off on.
      reason: REMOTE_UNAVAILABLE_REASON,
    };
  },

  take: async (): Promise<QueuedPeerMessage[]> => {
    // Nothing inbound can have arrived, since nothing can be delivered here.
    // Returning [] (rather than throwing) lets a drain call in the turn loop
    // merge local and remote traffic without a branch.
    return [];
  },
};
