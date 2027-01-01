/**
 * Load `bootstrap-env.ts` for an offline script, and name `--as-group-member`
 * when the run-as guard refuses it (#3548). The guard's own message stays
 * server-neutral; `bootstrap-env` prints it and calls `process.exit`, so the
 * exit is turned into a throw for the length of the import. Any other error is
 * rethrown untouched.
 */
class BootstrapExit extends Error {}

type Sink = { error: (message: string) => void; exit: (code: number) => void };

export async function loadBootstrapEnv(
  load: () => Promise<unknown> = () => import('../../src/bootstrap-env.js'),
  sink: Sink = { error: (m) => console.error(m), exit: (c) => process.exit(c) }
): Promise<void> {
  const realExit = process.exit;
  const realError = console.error;
  let refusal = '';
  process.exit = ((code?: number) => {
    throw new BootstrapExit(`bootstrap-env exited with ${code ?? 0}`);
  }) as typeof process.exit;
  console.error = (...args: unknown[]) => {
    refusal += `${args.join(' ')}\n`;
    realError(...args);
  };
  let refused = false;
  try {
    await load();
  } catch (e) {
    if (!(e instanceof BootstrapExit)) throw e;
    refused = true;
  } finally {
    process.exit = realExit;
    console.error = realError;
  }
  if (!refused) return;
  if (refusal.includes('PUID/PGID say')) {
    sink.error("Run this as a member of the site's group with `-- --as-group-member`, or as the site's service account.");
  }
  sink.exit(1);
}
