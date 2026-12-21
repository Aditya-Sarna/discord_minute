import type { DatabaseSync } from "node:sqlite";
import { hasStopReview } from "./consent.js";
import { endpointId, resolveRequester, unseal, type Destination, type IdentityKeys } from "./identity.js";
import type { Playground } from "../types.js";
import type { Templates } from "./delivery.js";

export type Pilot = {
  destination: Destination;
  keys: IdentityKeys;
  playground: Playground;
  repoId: string;
  templates?: Templates;
};

/** Reconstruct only the original recipient, never a newer binding for the member. */
export function activeRecipient(db: DatabaseSync, pilot: Pilot, grantId: string) {
  const { destination, keys, repoId, playground } = pilot;
  const endpoint = endpointId(db, destination);
  if (!endpoint || hasStopReview(db, endpoint)) return;
  const contact = db.prepare(`
    SELECT c.id, c.recipient_enc FROM wa_contacts c
    JOIN wa_bindings b ON b.contact_id = c.id JOIN wa_grants g ON g.binding_id = b.id
    WHERE g.id = ? AND c.endpoint_id = ? AND c.consent = 'allowed'
  `).get(grantId, endpoint);
  if (!(contact?.recipient_enc instanceof Uint8Array)) return;
  const scope = { endpointId: endpoint, playgroundId: playground.id, repoId };
  let bsuid: string;
  try {
    bsuid = unseal([endpoint, String(contact.id)], contact.recipient_enc, keys.encryption);
  } catch {
    return;
  }
  const sender = { ...destination, bsuid };
  const requester = resolveRequester(db, scope, sender, keys.lookup, Date.now());
  if (requester?.grantId !== grantId || requester.contactId !== contact.id) return;
  return { scope, sender, requester };
}
