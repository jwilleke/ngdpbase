/**
 * #1825 slice 2: the owner an audit row names, so the owner's access view
 * (`searchEntriesAbout`) lists it whoever acted. These are the helpers every
 * page, file and vault event reaches the owner through.
 */
import { describe, it, expect, vi } from 'vitest';
import { auditOwnerOf, auditOwnerOfPage, vaultPageOwnerUsername } from '../auditOwner';
import { recordIsAbout } from '../../providers/BaseAuditProvider';

const engineWith = (identityIdOf?: (ctx: unknown, username: string) => Promise<string | null>) => ({
  getManager: vi.fn((name: string) => (name === 'IdentityManager' && identityIdOf ? { identityIdOf } : null)),
  getSystemPrincipal: vi.fn()
});

describe('vaultPageOwnerUsername', () => {
  it('names the vault owner of a vault page', () => {
    expect(vaultPageOwnerUsername('vaults/ann/default/Diary')).toBe('ann');
  });
  it('names no owner for a public page, a shared folder page, or a non-name', () => {
    expect(vaultPageOwnerUsername('Main')).toBeNull();
    expect(vaultPageOwnerUsername('shared/team/Plan')).toBeNull();
    expect(vaultPageOwnerUsername(undefined)).toBeNull();
  });
});

describe('auditOwnerOf', () => {
  it('names the owner by identity @id with the username beside it (#2041)', async () => {
    const owner = await auditOwnerOf(engineWith(async () => 'urn:uuid:ann'), 'ann');
    expect(owner).toEqual({ owner: 'urn:uuid:ann', ownerUser: 'ann' });
  });

  it('writes the username as it is when the identity store has no answer or throws', async () => {
    expect(await auditOwnerOf(engineWith(async () => null), 'ann')).toEqual({ owner: 'ann', ownerUser: 'ann' });
    expect(await auditOwnerOf(engineWith(async () => { throw new Error('down'); }), 'ann')).toEqual({ owner: 'ann', ownerUser: 'ann' });
    expect(await auditOwnerOf(engineWith(), 'ann')).toEqual({ owner: 'ann', ownerUser: 'ann' });
  });

  it('names nobody for no username, the shared folders container or a reserved name', async () => {
    const engine = engineWith(async () => 'urn:uuid:x');
    expect(await auditOwnerOf(engine, undefined)).toEqual({});
    expect(await auditOwnerOf(engine, '')).toEqual({});
    expect(await auditOwnerOf(engine, 'anonymous')).toEqual({});
    expect(await auditOwnerOf(engine, 'urn:uuid:ann')).toEqual({});
  });
});

describe('auditOwnerOfPage', () => {
  it('names the vault owner of a vault page, and the row then matches that person', async () => {
    const owner = await auditOwnerOfPage(engineWith(async () => 'urn:uuid:ann'), 'vaults/ann/default/Diary');
    expect(owner).toEqual({ owner: 'urn:uuid:ann', ownerUser: 'ann' });
    const row = { user: 'admin', metadata: owner };
    expect(recordIsAbout(row, 'ann', 'urn:uuid:ann')).toBe(true);
    expect(recordIsAbout(row, 'bob', 'urn:uuid:bob')).toBe(false);
  });

  it('names no owner for a public page: its record stays as it was', async () => {
    expect(await auditOwnerOfPage(engineWith(async () => 'urn:uuid:ann'), 'Main')).toEqual({});
    expect(await auditOwnerOfPage(engineWith(async () => 'urn:uuid:ann'), 'shared/team/Plan')).toEqual({});
  });
});
