/**
 * Records the life of a job vault pass in the audit log (#1920): granted, used
 * (once per run per vault) and ended. The pass registry lives next to the key
 * bag in `privateStoreUnlock.ts` and has no engine, so it reports plain events;
 * this is the one listener that turns them into rows, bound once at start-up.
 *
 * A row names the owner, the run and the vault ids. It never holds a key, the
 * bag's handle, a checkpoint or a record's content: the events it reads carry none.
 * A row that cannot be written is counted and logged by `recordAuditEvent`;
 * it never stops a read, a grant or a sign-out.
 */

import { onJobVaultPassEvent, type JobVaultPassEvent } from './privateStoreUnlock.js';
import { recordAuditEvent, type AuditEventSink } from './auditEvents.js';
import { AUDIT_EVENT } from './auditEventNames.js';
import logger from './logger.js';

const EVENT_NAME = {
  granted: AUDIT_EVENT.JOB_VAULT_PASS_GRANTED,
  used: AUDIT_EVENT.JOB_VAULT_PASS_USED,
  ended: AUDIT_EVENT.JOB_VAULT_PASS_ENDED
} as const;

/** Start recording pass events through `engine`'s AuditManager; returns the way to stop. */
export function bindJobVaultPassAudit(engine: { getManager(name: string): unknown }): () => void {
  return onJobVaultPassEvent((event: JobVaultPassEvent) => {
    const sink = (engine.getManager('AuditManager') as AuditEventSink | null) ?? null;
    const eventType = EVENT_NAME[event.kind];
    void recordAuditEvent(sink, {
      eventType,
      user: event.owner,
      ipAddress: event.ipAddress,
      action: eventType,
      result: 'success',
      severity: 'low',
      resource: event.runId,
      resourceType: 'job-run',
      metadata: {
        runId: event.runId,
        ...(event.vaults ? { vaults: event.vaults } : {}),
        ...(event.vault ? { vault: event.vault } : {}),
        ...(event.reason ? { reason: event.reason } : {})
      }
    }, (err) => logger.warn(`[job-vault-pass] Audit record failed for ${eventType}:`, err))
      .catch((err: unknown) => logger.warn(`[job-vault-pass] Audit record refused for ${eventType}:`, err));
  });
}
