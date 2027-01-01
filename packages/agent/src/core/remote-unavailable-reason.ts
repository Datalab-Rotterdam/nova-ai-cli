/**
 * The message a remote transport returns while no cross-machine carrier
 * exists upstream. Kept in its own module so both the trait definition
 * (`remote-transport.ts`) and the hardcoded stub (`remote-pending-upstream.ts`)
 * quote exactly the same string, and so a future real transport cannot
 * accidentally reword it.
 */
export const REMOTE_UNAVAILABLE_REASON =
  "Remote sessions are not implemented upstream yet: the transport seam exists, but there is no cross-machine carrier in this build. Sessions on this machine work today; a remote peer needs the carrier (upstream work, not yet signed off).";
