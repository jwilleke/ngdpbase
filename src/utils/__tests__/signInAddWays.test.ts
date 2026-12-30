/**
 * #2363 — one answer to "what can this account add?" for the red enrol banner
 * and /auth/reauth, so the two pages cannot give different advice.
 */
import { signInAddWays } from '../signInAddWays.js';

describe('#2363 signInAddWays', () => {
  test('a passkey is offered wherever one can be added', () => {
    expect(signInAddWays({ addPasskey: true }, true, false).passkey).toBe(true);
  });

  test('the app at the passkey level needs a password; without one it is not offered', () => {
    const noPassword = signInAddWays({ addTotp: true }, true, false);
    expect(noPassword.app).toBe(false);
    expect(noPassword.kind).toBe('administrator');
    expect(signInAddWays({ addTotp: true }, true, true).app).toBe(true);
  });

  test('where no passkey is needed the app confirms without a password', () => {
    const r = signInAddWays({ addTotp: true }, false, false);
    expect(r.app).toBe(true);
    expect(r.kind).toBe('app');
  });

  test('both a passkey and an app can be offered together', () => {
    const r = signInAddWays({ addPasskey: true, addTotp: true }, true, true);
    expect(r).toMatchObject({ passkey: true, app: true, kind: 'passkey' });
  });

  test('an outside provider is named when nothing can be added here', () => {
    const r = signInAddWays({ outside: ['Example ID'] }, true, true);
    expect(r).toMatchObject({ passkey: false, app: false, kind: 'outside', outside: ['Example ID'] });
  });

  test('missing ways, or nothing allowed, means an administrator', () => {
    expect(signInAddWays(undefined, true, false).kind).toBe('administrator');
    expect(signInAddWays({ addPasskey: false, addTotp: false, outside: [] }, true, true).kind).toBe('administrator');
  });
});
