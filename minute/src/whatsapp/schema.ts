import type { DatabaseSync } from "node:sqlite";

const schema = `
  CREATE TABLE wa_endpoints (
    id TEXT PRIMARY KEY NOT NULL,
    app_id TEXT NOT NULL,
    waba_id TEXT NOT NULL,
    phone_number_id TEXT NOT NULL,
    disabled_ms INTEGER,
    UNIQUE (waba_id, phone_number_id)
  );

  CREATE TABLE wa_contacts (
    id TEXT PRIMARY KEY NOT NULL,
    endpoint_id TEXT NOT NULL REFERENCES wa_endpoints(id),
    sender_tag BLOB NOT NULL,
    recipient_enc BLOB,
    consent TEXT NOT NULL DEFAULT 'unknown'
      CHECK (consent IN ('unknown', 'allowed', 'stopped')),
    consent_ms INTEGER,
    last_user_ms INTEGER,
    UNIQUE (endpoint_id, sender_tag),
    UNIQUE (endpoint_id, id)
  );

  CREATE TABLE wa_members (
    id TEXT PRIMARY KEY NOT NULL,
    directory_subject TEXT NOT NULL UNIQUE,
    disabled_ms INTEGER
  );

  CREATE TABLE wa_invites (
    digest BLOB PRIMARY KEY NOT NULL,
    endpoint_id TEXT NOT NULL REFERENCES wa_endpoints(id),
    member_id TEXT NOT NULL REFERENCES wa_members(id),
    expires_ms INTEGER NOT NULL,
    used_ms INTEGER,
    void_ms INTEGER
  );

  CREATE TABLE wa_bindings (
    id TEXT PRIMARY KEY NOT NULL,
    endpoint_id TEXT NOT NULL,
    contact_id TEXT NOT NULL,
    member_id TEXT NOT NULL REFERENCES wa_members(id),
    linked_ms INTEGER NOT NULL,
    revoked_ms INTEGER,
    FOREIGN KEY (endpoint_id, contact_id) REFERENCES wa_contacts(endpoint_id, id)
  );
  CREATE UNIQUE INDEX wa_bound_contact ON wa_bindings(contact_id)
    WHERE revoked_ms IS NULL;
  CREATE UNIQUE INDEX wa_bound_member ON wa_bindings(endpoint_id, member_id)
    WHERE revoked_ms IS NULL;

  CREATE TABLE wa_grants (
    id TEXT PRIMARY KEY NOT NULL,
    binding_id TEXT NOT NULL REFERENCES wa_bindings(id),
    playground_id TEXT NOT NULL,
    repo_id TEXT NOT NULL,
    granted_ms INTEGER NOT NULL,
    revoked_ms INTEGER,
    UNIQUE (id, repo_id)
  );
  CREATE UNIQUE INDEX wa_live_grant ON wa_grants(binding_id, playground_id)
    WHERE revoked_ms IS NULL;

  CREATE TABLE wa_events (
    id TEXT PRIMARY KEY NOT NULL,
    endpoint_id TEXT NOT NULL REFERENCES wa_endpoints(id),
    kind TEXT NOT NULL,
    wamid TEXT NOT NULL,
    provider_ms INTEGER NOT NULL,
    received_ms INTEGER NOT NULL,
    decision TEXT NOT NULL,
    job_id TEXT UNIQUE REFERENCES jobs(id) ON DELETE SET NULL,
    UNIQUE (endpoint_id, kind, wamid)
  );
  CREATE INDEX wa_events_age ON wa_events(received_ms);

  CREATE TABLE wa_runs (
    run_id TEXT PRIMARY KEY NOT NULL REFERENCES runs(id),
    start_event_id TEXT NOT NULL UNIQUE REFERENCES wa_events(id),
    grant_id TEXT NOT NULL,
    repo_id TEXT NOT NULL,
    pr_number INTEGER,
    version INTEGER NOT NULL DEFAULT 0 CHECK (version >= 0),
    revision INTEGER NOT NULL DEFAULT 0 CHECK (revision >= 0),
    active_job_id TEXT UNIQUE REFERENCES jobs(id),
    closed_ms INTEGER,
    FOREIGN KEY (grant_id, repo_id) REFERENCES wa_grants(id, repo_id),
    UNIQUE (run_id, grant_id),
    UNIQUE (repo_id, pr_number)
  );
  CREATE INDEX wa_owned_runs ON wa_runs(grant_id, closed_ms);

  CREATE TABLE wa_revisions (
    run_id TEXT NOT NULL REFERENCES wa_runs(run_id),
    revision INTEGER NOT NULL CHECK (revision > 0),
    commit_sha TEXT NOT NULL,
    proof_key TEXT NOT NULL,
    created_ms INTEGER NOT NULL,
    PRIMARY KEY (run_id, revision)
  );

  CREATE TABLE wa_approvals (
    run_id TEXT NOT NULL,
    revision INTEGER NOT NULL,
    event_id TEXT NOT NULL UNIQUE REFERENCES wa_events(id),
    approved_ms INTEGER NOT NULL,
    handoff TEXT NOT NULL CHECK (handoff IN ('pending', 'done', 'blocked', 'unknown')),
    PRIMARY KEY (run_id, revision),
    FOREIGN KEY (run_id, revision) REFERENCES wa_revisions(run_id, revision)
  );

  CREATE TABLE wa_outbox (
    id TEXT PRIMARY KEY NOT NULL,
    endpoint_id TEXT NOT NULL REFERENCES wa_endpoints(id),
    grant_id TEXT NOT NULL REFERENCES wa_grants(id),
    run_id TEXT,
    revision INTEGER,
    effect_key TEXT NOT NULL,
    payload_ref TEXT,
    state TEXT NOT NULL CHECK (state IN
      ('pending', 'sending', 'accepted', 'unknown', 'failed', 'suppressed')),
    attempts INTEGER NOT NULL DEFAULT 0,
    due_ms INTEGER NOT NULL,
    updated_ms INTEGER NOT NULL,
    wamid TEXT,
    UNIQUE (run_id, effect_key),
    UNIQUE (endpoint_id, wamid),
    FOREIGN KEY (run_id, grant_id) REFERENCES wa_runs(run_id, grant_id),
    FOREIGN KEY (run_id, revision) REFERENCES wa_revisions(run_id, revision),
    CHECK (run_id IS NOT NULL OR (revision IS NULL AND effect_key GLOB 'select/?*')),
    CHECK (state <> 'accepted' OR wamid IS NOT NULL)
  );
  CREATE UNIQUE INDEX wa_select_once ON wa_outbox(grant_id, effect_key)
    WHERE run_id IS NULL;
  CREATE INDEX wa_send_due ON wa_outbox(state, due_ms);

  CREATE TABLE wa_actions (
    digest BLOB PRIMARY KEY NOT NULL,
    outbox_id TEXT NOT NULL REFERENCES wa_outbox(id),
    run_id TEXT NOT NULL REFERENCES wa_runs(run_id),
    revision INTEGER,
    action TEXT NOT NULL,
    expires_ms INTEGER NOT NULL,
    used_event_id TEXT UNIQUE REFERENCES wa_events(id),
    FOREIGN KEY (run_id, revision) REFERENCES wa_revisions(run_id, revision),
    CHECK (action <> 'approve' OR revision IS NOT NULL)
  );

  CREATE TABLE wa_audit (
    id TEXT PRIMARY KEY NOT NULL,
    at_ms INTEGER NOT NULL,
    actor_id TEXT,
    action TEXT NOT NULL,
    target_id TEXT,
    result TEXT NOT NULL,
    reason_code TEXT NOT NULL
  );
  CREATE INDEX wa_audit_age ON wa_audit(at_ms);
`;

const consentSchema = `
  CREATE TABLE wa_consent_events (
    id TEXT PRIMARY KEY NOT NULL,
    contact_id TEXT NOT NULL REFERENCES wa_contacts(id),
    event_id TEXT UNIQUE REFERENCES wa_events(id) ON DELETE SET NULL,
    actor_id TEXT,
    source TEXT NOT NULL CHECK (source IN ('whatsapp', 'operator')),
    policy TEXT NOT NULL,
    decision TEXT NOT NULL CHECK (decision IN ('allowed', 'stopped')),
    effective_ms INTEGER NOT NULL,
    recorded_ms INTEGER NOT NULL
  );
  CREATE INDEX wa_consent_history ON wa_consent_events(contact_id, recorded_ms);
  CREATE INDEX wa_pending_stops ON wa_events(endpoint_id) WHERE decision = 'stop_review';
`;

const payloadSchema = `
  CREATE TABLE wa_payloads (
    id TEXT PRIMARY KEY NOT NULL,
    outbox_id TEXT NOT NULL UNIQUE REFERENCES wa_outbox(id) ON DELETE CASCADE,
    encrypted BLOB NOT NULL
  );
  CREATE TRIGGER wa_clear_payload AFTER UPDATE OF payload_ref ON wa_outbox
  WHEN NEW.payload_ref IS NULL
  BEGIN
    DELETE FROM wa_payloads WHERE outbox_id = NEW.id;
  END;
`;

const routingSchema = `
  ALTER TABLE wa_actions ADD COLUMN run_version INTEGER;
  ALTER TABLE wa_actions ADD COLUMN source_id TEXT REFERENCES wa_outbox(id);
  CREATE INDEX wa_prompt_actions ON wa_actions(outbox_id);
  CREATE INDEX wa_run_actions ON wa_actions(run_id, run_version);
  CREATE TABLE wa_selections (
    outbox_id TEXT PRIMARY KEY NOT NULL REFERENCES wa_outbox(id) ON DELETE CASCADE,
    encrypted BLOB NOT NULL,
    expires_ms INTEGER NOT NULL
  );
  CREATE INDEX wa_selection_expiry ON wa_selections(expires_ms);

  CREATE TRIGGER wa_immutable_preview BEFORE UPDATE ON wa_revisions
  BEGIN
    SELECT RAISE(ABORT, 'Published WhatsApp revisions are immutable');
  END;

  CREATE TRIGGER wa_expire_actions AFTER UPDATE OF version ON wa_runs
  WHEN NEW.version <> OLD.version
  BEGIN
    UPDATE wa_actions SET expires_ms = 0 WHERE run_id = NEW.run_id AND used_event_id IS NULL;
  END;

  CREATE TRIGGER wa_discard_actions AFTER UPDATE OF state ON wa_outbox
  WHEN NEW.state IN ('failed', 'suppressed')
  BEGIN
    UPDATE wa_actions SET expires_ms = 0 WHERE outbox_id = NEW.id;
    DELETE FROM wa_selections WHERE outbox_id = NEW.id;
  END;
`;

const deliverySchema = `
  ALTER TABLE wa_outbox ADD COLUMN created_ms INTEGER;
  UPDATE wa_outbox SET created_ms = updated_ms;
  ALTER TABLE wa_outbox ADD COLUMN callback_id TEXT;
  CREATE UNIQUE INDEX wa_callback_id ON wa_outbox(callback_id);
  ALTER TABLE wa_outbox ADD COLUMN mode TEXT NOT NULL DEFAULT 'session' CHECK(mode IN ('session','template'));
  ALTER TABLE wa_outbox ADD COLUMN delivery TEXT CHECK(delivery IN ('sent','delivered','read','failed'));
  CREATE TABLE wa_notifications (
    outbox_id TEXT PRIMARY KEY NOT NULL REFERENCES wa_outbox(id) ON DELETE CASCADE,
    contact_id TEXT NOT NULL REFERENCES wa_contacts(id),
    run_id TEXT NOT NULL REFERENCES wa_runs(run_id),
    reserved_ms INTEGER NOT NULL
  );
  CREATE INDEX wa_notification_limit ON wa_notifications(contact_id, reserved_ms);
`;

const outcomeSchema = `
  ALTER TABLE wa_runs ADD COLUMN check_after_ms INTEGER NOT NULL DEFAULT 0;
  CREATE TABLE wa_github_receipts (
    delivery TEXT PRIMARY KEY NOT NULL,
    run_id TEXT NOT NULL REFERENCES wa_runs(run_id),
    received_ms INTEGER NOT NULL
  );
  CREATE TABLE wa_outcomes (
    run_id TEXT PRIMARY KEY NOT NULL,
    revision INTEGER NOT NULL,
    outcome TEXT NOT NULL CHECK(outcome IN ('merged','closed','changes_requested')),
    recorded_ms INTEGER NOT NULL,
    FOREIGN KEY (run_id, revision) REFERENCES wa_revisions(run_id, revision)
  );
`;

const mediaSchema = `
  CREATE TABLE wa_media (
    event_id TEXT PRIMARY KEY NOT NULL REFERENCES wa_events(id),
    grant_id TEXT NOT NULL REFERENCES wa_grants(id),
    run_id TEXT,
    run_version INTEGER,
    encrypted BLOB,
    expires_ms INTEGER NOT NULL,
    state TEXT NOT NULL CHECK(state IN ('queued','running','confirm','used','failed','expired')),
    prompt_id TEXT UNIQUE REFERENCES wa_outbox(id),
    digest BLOB UNIQUE,
    confirmed_event_id TEXT UNIQUE REFERENCES wa_events(id),
    FOREIGN KEY (run_id, grant_id) REFERENCES wa_runs(run_id, grant_id)
  );
  CREATE INDEX wa_media_due ON wa_media(state, expires_ms);
  CREATE TRIGGER wa_media_changed AFTER UPDATE OF version ON wa_runs
  WHEN NEW.version <> OLD.version
  BEGIN
    UPDATE wa_media SET state = 'expired', encrypted = NULL, digest = NULL
      WHERE run_id = NEW.run_id AND state IN ('queued','running','confirm');
  END;
  CREATE TRIGGER wa_media_stopped AFTER UPDATE OF consent ON wa_contacts
  WHEN NEW.consent <> 'allowed'
  BEGIN
    UPDATE wa_media SET state = 'expired', encrypted = NULL, digest = NULL
    WHERE grant_id IN (SELECT g.id FROM wa_grants g JOIN wa_bindings b ON b.id = g.binding_id
      WHERE b.contact_id = NEW.id) AND state IN ('queued','running','confirm');
  END;
  CREATE TRIGGER wa_media_revoked AFTER UPDATE OF revoked_ms ON wa_grants
  WHEN NEW.revoked_ms IS NOT NULL
  BEGIN
    UPDATE wa_media SET state = 'expired', encrypted = NULL, digest = NULL
      WHERE grant_id = NEW.id AND state IN ('queued','running','confirm');
  END;
`;

const lifecycleSchema = `
  ALTER TABLE wa_runs ADD COLUMN scrubbed_ms INTEGER;
  ALTER TABLE wa_revisions ADD COLUMN event_id TEXT REFERENCES wa_events(id);
  CREATE UNIQUE INDEX wa_revision_event ON wa_revisions(event_id);
  CREATE INDEX wa_closed_runs ON wa_runs(closed_ms, scrubbed_ms);
  CREATE INDEX wa_proof_keys ON wa_revisions(proof_key);
  CREATE INDEX wa_action_sources ON wa_actions(source_id);
  CREATE INDEX wa_messages_age ON wa_outbox(updated_ms) WHERE run_id IS NULL;
  CREATE TABLE IF NOT EXISTS wa_publications (
    job_id TEXT PRIMARY KEY NOT NULL REFERENCES jobs(id),
    run_id TEXT NOT NULL UNIQUE REFERENCES wa_runs(run_id),
    proof_key TEXT NOT NULL UNIQUE,
    commit_sha TEXT NOT NULL,
    encrypted BLOB NOT NULL,
    state TEXT NOT NULL CHECK(state IN ('checking','unknown')),
    created_ms INTEGER NOT NULL
  );
`;

export function immediate<T>(db: DatabaseSync, action: () => T): T {
  db.exec("BEGIN IMMEDIATE");
  try {
    const result = action();
    db.exec("COMMIT");
    return result;
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
}

export function migrateWhatsApp(db: DatabaseSync): void {
  immediate(db, () => {
    db.exec("CREATE TABLE IF NOT EXISTS wa_schema_versions (version INTEGER PRIMARY KEY, applied_ms INTEGER NOT NULL)");
    const versions = db.prepare("SELECT version FROM wa_schema_versions ORDER BY version").all();
    const migrations = [schema, consentSchema, payloadSchema, routingSchema, deliverySchema, outcomeSchema, mediaSchema,
      lifecycleSchema];
    if (versions.length > migrations.length || versions.some((row, i) => row.version !== i + 1)) {
      throw new Error("Unsupported WhatsApp schema version");
    }
    // Install on existing pilot databases without renumbering later feature migrations.
    db.exec(`CREATE TABLE IF NOT EXISTS wa_identity_reviews (
      event_id TEXT PRIMARY KEY NOT NULL REFERENCES wa_events(id),
      binding_id TEXT REFERENCES wa_bindings(id)
    )`);
    if (versions.length === migrations.length) return;
    for (let i = versions.length; i < migrations.length; i++) {
      db.exec(migrations[i]);
      db.prepare("INSERT INTO wa_schema_versions VALUES (?, ?)").run(i + 1, Date.now());
    }
    if (db.prepare("PRAGMA foreign_key_check").get()) throw new Error("WhatsApp migration failed foreign key check");
  });
}
