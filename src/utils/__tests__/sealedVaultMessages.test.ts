/**
 * The messages a person or an administrator reads for an encrypted vault that
 * is not set up say what to do and link the page that does it (#3566, #3463).
 * Issue numbers stay in the log.
 */

import { SealedVaultRefusedError } from '../privateStoreMeta';
import { unsealedVaultsAdminMessage } from '../plainAttention';

const ISSUE_NUMBER = /#\d/;

describe('SealedVaultRefusedError (#3566)', () => {
  test.each(['unopened', 'mismatch'] as const)('%s: names the way out, with the setup path and no issue number', (reason) => {
    const err = new SealedVaultRefusedError('molly', 'journal', reason);
    expect(err.message).toContain('/stores/journal');
    expect(err.message).not.toMatch(ISSUE_NUMBER);
    expect(err.fixUrl).toBe('/stores/journal');
  });

  test('unopened: says the vault is not set up and nothing was saved', () => {
    const err = new SealedVaultRefusedError('molly', 'journal', 'unopened');
    expect(err.message).toBe("This vault is encrypted and is not set up yet, so nothing can be read from or saved to it until then. Set it up at /stores/journal.");
  });
});

describe('the administrators\' notice for unencrypted files in encrypted vaults (#3566)', () => {
  test('is plain words, links the vault list, and holds no issue number', () => {
    const text = unsealedVaultsAdminMessage(
      [{ owner: 'admin', vault: 'default', state: 'unopened' }, { owner: 'molly', vault: 'journal', state: 'mismatch' }],
      [{ owner: 'molly', vault: 'default', files: 2, areas: ['pages'] }]
    );
    expect(text).toContain('/admin/stores');
    expect(text).toContain('admin/default');
    expect(text).toContain('molly/journal');
    expect(text).toContain('molly/default');
    expect(text).not.toMatch(ISSUE_NUMBER);
    expect(text).not.toMatch(/<[a-z]+>/);
  });
});
