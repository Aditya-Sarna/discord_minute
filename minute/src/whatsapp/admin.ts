import "dotenv/config";
import { randomUUID } from "node:crypto";
import { userInfo } from "node:os";
import { checkRepository } from "./repository.js";
import { loadConfig } from "../config.js";
import { closeDb, openDb } from "../db.js";
import { dataDir } from "../limits.js";
import { expireMedia } from "./media.js";
import { pruneFiles, pruneRecords } from "./retention.js";
import { pilotStatus } from "./status.js";
import { recheckPublication } from "./worker.js";
import {
  audit, disableMember, endpointId, grantRequester, identityKeys, issueInvitation,
  revokeRequester, unlinkSender,
} from "./identity.js";
import { immediate } from "./schema.js";
import { finishReview, operatorStop } from "./consent.js";

async function main() {
  const operator = userInfo().username;
  if (!process.env.WHATSAPP_OPERATOR || operator !== process.env.WHATSAPP_OPERATOR) {
    throw new Error("WhatsApp operator account required");
  }
  const [command, argument, extra] = process.argv.slice(2);
  const commands = ["init", "invite", "binding", "grant", "revoke", "unlink", "disable", "prune", "stop", "holds",
    "reviewed", "status", "recheck"];
  if (!commands.includes(command) || extra || (["init", "prune", "holds", "status"].includes(command) === Boolean(argument))) {
    throw new Error("Usage: whatsapp-admin init | invite <directory subject> | binding <member ID> | grant <binding ID> | revoke <grant ID> | unlink <binding ID> | disable <member ID> | prune | stop <binding ID> | holds | reviewed <event ID> | status | recheck <run ID>");
  }
  if (command === "invite" && !process.stdout.isTTY) throw new Error("Run invitations from a private interactive terminal");

  const destination = {
    appId: process.env.WHATSAPP_APP_ID ?? "",
    wabaId: process.env.WHATSAPP_WABA_ID ?? "",
    phoneNumberId: process.env.WHATSAPP_PHONE_NUMBER_ID ?? "",
  };
  if (!Object.values(destination).every(id => /^\d+$/.test(id))) {
    throw new Error("Configure the WhatsApp app, WABA and phone number IDs");
  }
  const db = openDb();
  const currentEndpoint = endpointId(db, destination);
  // Off-platform opt-outs must work even when the project configuration is unavailable.
  if (currentEndpoint) {
    switch (command) {
      case "status":
        console.log(JSON.stringify(pilotStatus(db, currentEndpoint), null, 2));
        return;
      case "stop":
        console.log(operatorStop(db, currentEndpoint, argument, operator));
        return;
      case "holds":
        console.table(db.prepare(`SELECT e.id, e.received_ms, e.decision, h.binding_id FROM wa_events e
          LEFT JOIN wa_identity_reviews h ON h.event_id = e.id
          WHERE e.endpoint_id = ? AND e.decision IN ('stop_review', 'identity_review')`)
          .all(currentEndpoint));
        console.table(db.prepare(`SELECT p.run_id, p.commit_sha, p.created_ms FROM wa_publications p
          JOIN wa_runs r ON r.run_id = p.run_id JOIN wa_grants g ON g.id = r.grant_id
          JOIN wa_bindings b ON b.id = g.binding_id WHERE b.endpoint_id = ? AND p.state = 'unknown'`)
          .all(currentEndpoint));
        return;
      case "reviewed":
        finishReview(db, currentEndpoint, argument, operator);
        console.log("Review completed");
        return;
    }
  }
  const repoId = process.env.WHATSAPP_REPO_ID ?? "";
  const playgroundId = process.env.WHATSAPP_PLAYGROUND_ID;
  if (!/^\d+$/.test(repoId) || !playgroundId) {
    throw new Error("Configure the WhatsApp playground and repository IDs");
  }
  const matches = loadConfig().playgrounds.filter(playground => playground.id === playgroundId);
  if (matches.length !== 1 || !matches[0].allow.paths.some(path => path.trim())) {
    throw new Error("Configure one matching playground with a nonempty path allowlist");
  }
  if (command === "init" || command === "grant") {
    identityKeys(process.env);
    const github = matches[0].github;
    await checkRepository(github.owner, github.repo, repoId);
  }

  if (command === "init") {
    const id = currentEndpoint ?? immediate(db, () => {
      const existing = endpointId(db, destination);
      if (existing) return existing;
      const id = randomUUID();
      db.prepare("INSERT INTO wa_endpoints(id, app_id, waba_id, phone_number_id) VALUES (?, ?, ?, ?)")
        .run(id, destination.appId, destination.wabaId, destination.phoneNumberId);
      audit(db, Date.now(), operator, "init", id, "allowed", "endpoint_registered");
      return id;
    });
    console.log(id);
    return;
  }
  if (!currentEndpoint) throw new Error("Initialize the configured WhatsApp endpoint");
  const scope = { endpointId: currentEndpoint, playgroundId, repoId };
  switch (command) {
    case "invite":
      console.log(issueInvitation(db, currentEndpoint, argument, operator));
      break;
    case "binding":
      console.log(db.prepare("SELECT id FROM wa_bindings WHERE endpoint_id = ? AND member_id = ? AND revoked_ms IS NULL")
        .get(currentEndpoint, argument)?.id ?? "No active binding in scope");
      break;
    case "grant":
      console.log(grantRequester(db, scope, argument, operator));
      break;
    case "revoke":
      console.log(revokeRequester(db, scope, argument, operator) ? "Revoked" : "No active grant in scope");
      break;
    case "unlink":
      console.log(unlinkSender(db, currentEndpoint, argument, operator) ? "Unlinked" : "No active binding in scope");
      break;
    case "disable":
      console.log(disableMember(db, argument, operator) ? "Disabled" : "No active member");
      break;
    case "recheck":
      recheckPublication(db, scope, argument, operator);
      console.log("Queued a read-only draft check");
      break;
    case "prune":
      expireMedia(db);
      console.log({ ...pruneRecords(db), ...await pruneFiles(db, dataDir()) });
      break;
  }
}

main().catch(error => {
  // SQLite errors can include values or schema details. Keep CLI failures bounded.
  console.error(error instanceof Error && !("code" in error) ? error.message : "WhatsApp operation failed");
  process.exitCode = 1;
}).finally(closeDb);
