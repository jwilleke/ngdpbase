/**
 * The application database's migration ledger (#1536), strictly ascending by
 * id (YYYYMMDDHHMMSS). Each entry is a frozen snapshot of what it did on its
 * date; see `sqliteMigrations.ts`.
 */
import type { Migration } from './sqliteMigrations.js';

const DATABASE_MIGRATIONS: Migration[] = [
  {
    // #1714: scheduled-job state, history, checkpoints and slot locks.
    id: '20261008180000',
    description: 'scheduled jobs: job_state, job_runs, job_checkpoints, job_leases',
    up: (db) => {
      db.exec(`CREATE TABLE job_state (
        job_id TEXT PRIMARY KEY,
        last_slot_done TEXT,
        next_slot TEXT,
        current_run TEXT,
        updated_at TEXT NOT NULL
      )`);
      db.exec(`CREATE TABLE job_runs (
        run_id TEXT PRIMARY KEY,
        job_id TEXT NOT NULL,
        started_at TEXT NOT NULL,
        record TEXT NOT NULL
      )`);
      db.exec('CREATE INDEX job_runs_by_job ON job_runs (job_id, started_at)');
      db.exec(`CREATE TABLE job_checkpoints (
        job_id TEXT NOT NULL,
        run_id TEXT NOT NULL,
        data TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        PRIMARY KEY (job_id, run_id)
      )`);
      db.exec(`CREATE TABLE job_leases (
        job_id TEXT NOT NULL,
        slot TEXT NOT NULL,
        owner TEXT NOT NULL,
        expires_at INTEGER NOT NULL,
        PRIMARY KEY (job_id, slot)
      )`);
    }
  },
  {
    // #1715: the schedule a job's slots were computed from, so a rule changed
    // while the server was down is recomputed rather than caught up.
    id: '20261009140000',
    description: 'scheduled jobs: job_state.rule',
    up: (db) => {
      db.exec('ALTER TABLE job_state ADD COLUMN rule TEXT');
    }
  },
  {
    // #1537: the audit log in the database. `row_id` is the order records were
    // written, which is chain order; `seq` repeats after a chain restart, so
    // it is not the key. `record` is the stamped record exactly as hashed;
    // the other columns are copies of its fields for the indexes. A retention
    // checkpoint holds the seq and hash of the last record it removed, so
    // what remains verifies from it.
    id: '20261022120000',
    description: 'audit log: audit_events, audit_checkpoints',
    up: (db) => {
      db.exec(`CREATE TABLE audit_events (
        row_id INTEGER PRIMARY KEY AUTOINCREMENT,
        id TEXT NOT NULL UNIQUE,
        seq INTEGER NOT NULL,
        prev_hash TEXT NOT NULL,
        hash TEXT NOT NULL,
        timestamp TEXT NOT NULL,
        event_type TEXT NOT NULL,
        user TEXT,
        actor TEXT,
        owner TEXT,
        resource TEXT,
        action TEXT,
        result TEXT,
        severity TEXT,
        record TEXT NOT NULL
      )`);
      db.exec('CREATE INDEX audit_events_by_time ON audit_events (timestamp)');
      db.exec('CREATE INDEX audit_events_by_type ON audit_events (event_type, timestamp)');
      db.exec('CREATE INDEX audit_events_by_user ON audit_events (user, timestamp)');
      db.exec('CREATE INDEX audit_events_by_actor ON audit_events (actor, timestamp)');
      db.exec('CREATE INDEX audit_events_by_owner ON audit_events (owner, timestamp)');
      db.exec('CREATE INDEX audit_events_by_resource ON audit_events (resource, timestamp)');
      db.exec(`CREATE TABLE audit_checkpoints (
        checkpoint_id INTEGER PRIMARY KEY AUTOINCREMENT,
        through_row INTEGER NOT NULL,
        seq INTEGER NOT NULL,
        hash TEXT NOT NULL,
        removed INTEGER NOT NULL,
        cutoff TEXT NOT NULL,
        retention_days INTEGER NOT NULL,
        created_at TEXT NOT NULL
      )`);
    }
  },
  {
    // #2072: requests for review. `details` is the request's JSON, which can
    // be personal: RequestManager writes rows only while this database is
    // encrypted. A failed handler leaves the row `open`, with `failure` and
    // `failed_at` saying why and when.
    id: '20261025120000',
    description: 'reviews: review_requests',
    up: (db) => {
      db.exec(`CREATE TABLE review_requests (
        id TEXT PRIMARY KEY,
        kind TEXT NOT NULL,
        handler_id TEXT NOT NULL,
        decide_permission TEXT NOT NULL,
        subject TEXT NOT NULL,
        summary TEXT NOT NULL,
        details TEXT NOT NULL,
        status TEXT NOT NULL,
        filed_at TEXT NOT NULL,
        filed_by TEXT NOT NULL,
        decided_at TEXT,
        decided_by TEXT,
        note TEXT,
        outcome TEXT,
        failed_at TEXT,
        failure TEXT
      )`);
      db.exec('CREATE INDEX review_requests_by_status ON review_requests (status, filed_at)');
      db.exec('CREATE INDEX review_requests_by_decided ON review_requests (decided_at)');
    }
  },
  {
    // #2041: a row names the owner of its resource by identity @id in
    // `metadata.owner` and by username in `metadata.ownerUser`, so the rows
    // about an account can still be listed after the account (and its
    // identity record) is deleted. This column is the copy of `ownerUser`
    // for the index; rows written before it are null, and their `owner` is
    // the username anyway.
    id: '20261026120000',
    description: 'audit log: audit_events.owner_user',
    up: (db) => {
      db.exec('ALTER TABLE audit_events ADD COLUMN owner_user TEXT');
      db.exec('CREATE INDEX audit_events_by_owner_user ON audit_events (owner_user, timestamp)');
    }
  },
  {
    // #2799 (slice 2 of #2227): engine statuses, HL7 FHIR RequestPriority,
    // escalated flag, and append-only schema.org Action history rows.
    // Migrates existing 'open' rows once to 'new'.
    id: '20261224120000',
    description: 'reviews: statuses, priority, escalated and review_request_history',
    up: (db) => {
      db.exec("ALTER TABLE review_requests ADD COLUMN priority TEXT NOT NULL DEFAULT 'routine'");
      db.exec('ALTER TABLE review_requests ADD COLUMN escalated INTEGER NOT NULL DEFAULT 0');
      // Slice 1 finished an approved request: its handler ran and it has an outcome. Close those,
      // so they do not show as waiting under the new rule where approved stays open.
      db.exec("UPDATE review_requests SET status = 'closed' WHERE status = 'approved' AND outcome IS NOT NULL");
      db.exec("UPDATE review_requests SET status = 'new' WHERE status = 'open'");
      db.exec(`CREATE TABLE review_request_history (
        id TEXT PRIMARY KEY,
        request_id TEXT NOT NULL,
        action_type TEXT NOT NULL,
        action_status TEXT NOT NULL DEFAULT 'CompletedActionStatus',
        from_status TEXT,
        to_status TEXT,
        actor TEXT NOT NULL,
        at TEXT NOT NULL,
        note TEXT,
        FOREIGN KEY (request_id) REFERENCES review_requests(id) ON DELETE CASCADE
      )`);
      db.exec('CREATE INDEX review_request_history_by_request ON review_request_history (request_id, at)');
    }
  },
  {
    // #3029 (slice 3 of #2227): a request's current handler (`<kind>:<target>`,
    // null for rows filed before routing: those stay with their decide
    // permission), and the handler before and after each assign or forward.
    id: '20261230120000',
    description: 'reviews: routed_to and history from_handler / to_handler',
    up: (db) => {
      db.exec('ALTER TABLE review_requests ADD COLUMN routed_to TEXT');
      db.exec('ALTER TABLE review_request_history ADD COLUMN from_handler TEXT');
      db.exec('ALTER TABLE review_request_history ADD COLUMN to_handler TEXT');
    }
  },
  {
    // #3030: replies written on the core request page are seen by the
    // requester and the handlers. Every earlier note stays the handlers' own.
    id: '20261231000000',
    description: 'reviews: shared replies in review_request_history',
    up: (db) => {
      db.exec('ALTER TABLE review_request_history ADD COLUMN shared_reply INTEGER NOT NULL DEFAULT 0');
      db.exec('CREATE INDEX review_requests_by_filer ON review_requests (filed_by, filed_at)');
    }
  },
  {
    // #3451: only the hash of an outsider's private link is kept.
    id: '20261231010000',
    description: 'reviews: outsider private links',
    up: (db) => {
      db.exec('ALTER TABLE review_requests ADD COLUMN outsider_email TEXT');
      db.exec('ALTER TABLE review_requests ADD COLUMN outsider_token_hash TEXT');
      db.exec('CREATE UNIQUE INDEX review_requests_by_outsider_token ON review_requests (outsider_token_hash)');
      db.exec("CREATE TRIGGER review_requests_end_outsider_link AFTER UPDATE OF status ON review_requests WHEN NEW.status IN ('closed', 'rejected', 'withdrawn') BEGIN UPDATE review_requests SET outsider_token_hash = NULL WHERE id = NEW.id; END");
    }
  },
  {
    // #3032: SLA settings given for one request when it was filed.
    id: '20261231160000',
    description: 'reviews: per-request SLA override',
    up: (db) => {
      db.exec('ALTER TABLE review_requests ADD COLUMN sla TEXT');
    }
  }
];

export default DATABASE_MIGRATIONS;
