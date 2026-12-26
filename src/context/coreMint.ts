/**
 * Which request and job contexts core itself made (#2738).
 *
 * STUB: the red commit. Everything is accepted until the fix lands.
 */
export function markRequestSubject<T extends object>(subject: T): T {
  return subject;
}

export function markJobContext<T extends object>(ctx: T): T {
  return ctx;
}

export function isCoreMinted(_value: unknown): boolean {
  return true;
}
