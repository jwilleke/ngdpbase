import { passkeyEnrolmentNotice, passkeyIdLabel } from '../passkeyEnrolmentNotice';

describe('passkeyIdLabel (#3340)', () => {
  test('is the first 8 characters and three dots, the same text in the log and on the Profile page', () => {
    expect(passkeyIdLabel('N-Qr7w4yABCDEFGH')).toBe('N-Qr7w4y...');
  });

  test('never carries more of the id than the prefix', () => {
    const id = 'N-Qr7w4yABCDEFGHIJKLMNOP';
    expect(passkeyIdLabel(id)).not.toContain('ABCD');
  });
});

describe('passkeyEnrolmentNotice (#3340)', () => {
  test.each(['added', 'stored', 'pending', 'unsupported', 'vault-locked', 'failed'])('%s has a message the page can show', (state) => {
    const notice = passkeyEnrolmentNotice(state);
    expect(notice?.state).toBe(state);
    expect(notice?.text.length).toBeGreaterThan(10);
  });

  test('a copy that is only pending is never reported as unable to unlock the vault', () => {
    expect(passkeyEnrolmentNotice('pending')?.text).not.toMatch(/cannot unlock|will not unlock|does not unlock/i);
  });

  test('a site or account with no vault is told only that the passkey was added, with no word about a vault', () => {
    expect(passkeyEnrolmentNotice('added')?.text).toBe('Passkey added.');
  });

  test('a locked vault says how to get a copy', () => {
    expect(passkeyEnrolmentNotice('vault-locked')?.text).toMatch(/unlock your vault/i);
  });

  test.each([undefined, '', 'nope', 42, ['stored'], 'stored<script>'])('an unknown state (%j) gives no message, so a link cannot put its own words on the page', (state) => {
    expect(passkeyEnrolmentNotice(state)).toBeNull();
  });
});
