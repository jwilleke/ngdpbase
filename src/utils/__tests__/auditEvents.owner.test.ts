/**
 * #1825 slice 2: the content event builders carry the resource owner when the
 * caller names one, and nothing when it does not.
 */
import { describe, it, expect } from 'vitest';
import { buildAttachmentAuditEvent, buildPageMutationAuditEvent, buildPageViewAuditEvent } from '../auditEvents';
import { recordIsAbout } from '../../providers/BaseAuditProvider';

const OWNER = { owner: 'urn:uuid:ann', ownerUser: 'ann' };

describe('page events carry the page owner', () => {
  for (const op of ['create', 'edit', 'rename', 'link-rewrite'] as const) {
    it(`page-${op} by an admin is about the vault owner`, () => {
      const event = buildPageMutationAuditEvent({ op, username: 'admin', ipAddress: '1.2.3.4', pageName: 'vaults/ann/default/Diary', uuid: 'u1', ...OWNER, ...(op === 'rename' ? { fromPageName: 'vaults/ann/default/Old' } : {}) });
      expect(event.metadata).toMatchObject(OWNER);
      expect(recordIsAbout(event as unknown as Record<string, unknown>, 'ann', 'urn:uuid:ann')).toBe(true);
    });
  }

  it('a page with no owner named records none', () => {
    const event = buildPageMutationAuditEvent({ op: 'edit', username: 'bob', ipAddress: undefined, pageName: 'Main', uuid: 'u1' });
    expect(event.metadata).not.toHaveProperty('owner');
    expect(event.metadata).not.toHaveProperty('ownerUser');
  });

  it('page-read of a vault page by a share or an admin is about the vault owner', () => {
    const event = buildPageViewAuditEvent({ username: 'clinician', ipAddress: undefined, pageName: 'vaults/ann/default/Labs', uuid: 'u2', ...OWNER });
    expect(event.metadata).toMatchObject(OWNER);
    expect(recordIsAbout(event as unknown as Record<string, unknown>, 'ann', 'urn:uuid:ann')).toBe(true);
  });
});

describe('asset events carry the vault owner', () => {
  for (const op of ['upload', 'delete'] as const) {
    it(`asset-${op} of an unsealed vault file names its owner and store`, () => {
      const event = buildAttachmentAuditEvent({ op, username: 'ann', ipAddress: undefined, attachmentId: 'a1', filename: 'lab.pdf', inStore: { owner: 'urn:uuid:ann', ownerUser: 'ann', store: 'health' } });
      expect(event.metadata).toMatchObject({ ...OWNER, store: 'health' });
      expect(event.metadata).not.toHaveProperty('sealed');
      expect(recordIsAbout(event as unknown as Record<string, unknown>, 'ann', 'urn:uuid:ann')).toBe(true);
    });
  }

  it('a public file records no owner', () => {
    const event = buildAttachmentAuditEvent({ op: 'upload', username: 'ann', ipAddress: undefined, attachmentId: 'a2', filename: 'pub.png' });
    expect(event.metadata).not.toHaveProperty('owner');
  });
});
