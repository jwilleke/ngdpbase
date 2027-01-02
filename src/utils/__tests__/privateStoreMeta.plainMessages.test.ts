/**
 * What a person reads when an encrypted vault is refused: the sentence says
 * what to do and where, in plain words, with no issue number (#3566). The log
 * line keeps its references; the error's text does not.
 */
import { describe, test, expect, vi } from 'vitest';
import { SealedVaultRefusedError, refuseUnsealedVault } from '../privateStoreMeta';
import logger from '../logger';

describe('SealedVaultRefusedError reads in plain words', () => {
  test('a vault that is not set up says so, says nothing was saved, and where to set it up', () => {
    const err = new SealedVaultRefusedError('molly', 'journal', 'unopened');
    expect(err.message).toBe('The journal vault is encrypted and is not set up yet, so nothing was saved. Set it up at /stores/journal.');
    expect(err.fixUrl).toBe('/stores/journal');
    expect(err.message).not.toMatch(/#\d+/);
  });

  test('a vault that holds unencrypted files says it stays closed and where its owner encrypts it', () => {
    const err = new SealedVaultRefusedError('molly', 'phr', 'mismatch');
    expect(err.message).toBe('The phr vault should be encrypted and is not yet, so it stays closed and nothing was saved. Its owner encrypts it at /stores/phr.');
    expect(err.fixUrl).toBe('/stores/phr');
    expect(err.message).not.toMatch(/#\d+/);
  });

  test('the log line still names the issues for whoever reads the log', () => {
    const warn = vi.spyOn(logger, 'warn').mockImplementation(() => logger);
    expect(() => refuseUnsealedVault('molly', 'journal', 'unopened')).toThrow(SealedVaultRefusedError);
    expect(JSON.stringify(warn.mock.calls)).toContain('#1834');
    warn.mockRestore();
  });
});
