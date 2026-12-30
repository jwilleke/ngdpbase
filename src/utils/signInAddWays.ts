export interface SignInAddAdvice {
  passkey: boolean;
  app: boolean;
  outside: string[];
  kind: 'passkey' | 'app' | 'outside' | 'administrator';
}

/**
 * What this account can add to reach the sign-in level its role needs, for the
 * red enrol banner and /auth/reauth alike (#2363). A passkey wherever one can
 * be added; the app where it would confirm: at the passkey level only together
 * with a password, below it alone.
 */
export function signInAddWays(ways: Record<string, unknown> | undefined | null, needsPasskey: boolean, hasPassword: boolean): SignInAddAdvice {
  const w = ways ?? {};
  const passkey = w.addPasskey === true;
  const app = w.addTotp === true && (!needsPasskey || hasPassword);
  const outside = Array.isArray(w.outside) ? w.outside.filter((o): o is string => typeof o === 'string') : [];
  const kind = passkey ? 'passkey' : app ? 'app' : outside.length > 0 ? 'outside' : 'administrator';
  return { passkey, app, outside, kind };
}
