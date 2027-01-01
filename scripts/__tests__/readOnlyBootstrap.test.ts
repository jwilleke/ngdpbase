/** #3548 — a PUID/PGID refusal from bootstrap-env names the flag that lets a group member run the script. */
import { loadBootstrapEnv } from '../lib/readOnlyBootstrap';

describe('#3548 loadBootstrapEnv', () => {
  test('a PUID/PGID refusal gets the flag named, then the process exits 1', async () => {
    const err: string[] = [];
    const exit = vi.fn();
    const quiet = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    await loadBootstrapEnv(async () => {
      console.error('🔥🔥🔥 FATAL: Refusing to start: running as 501:20, but PUID/PGID say 480:501.');
      process.exit(1);
    }, { error: (m) => err.push(m), exit });
    quiet.mockRestore();
    expect(err.join('\n')).toContain('--as-group-member');
    expect(exit).toHaveBeenCalledWith(1);
  });

  test('another refusal gets no flag hint, and still exits 1', async () => {
    const err: string[] = [];
    const exit = vi.fn();
    const quiet = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    await loadBootstrapEnv(async () => {
      console.error('FATAL: Refusing to start: FAST_STORAGE is not set.');
      process.exit(1);
    }, { error: (m) => err.push(m), exit });
    quiet.mockRestore();
    expect(err).toEqual([]);
    expect(exit).toHaveBeenCalledWith(1);
  });

  test('a load that succeeds prints nothing and does not exit', async () => {
    const err: string[] = [];
    const exit = vi.fn();
    await loadBootstrapEnv(async () => undefined, { error: (m) => err.push(m), exit });
    expect(err).toEqual([]);
    expect(exit).not.toHaveBeenCalled();
  });

  test('an error that is not an exit is rethrown with nothing printed and no exit', async () => {
    const err: string[] = [];
    const exit = vi.fn();
    await expect(
      loadBootstrapEnv(async () => {
        throw new Error('Cannot find module ./config');
      }, { error: (m) => err.push(m), exit })
    ).rejects.toThrow('Cannot find module ./config');
    expect(err).toEqual([]);
    expect(exit).not.toHaveBeenCalled();
  });

  test('process.exit is restored afterwards', async () => {
    const before = process.exit;
    await loadBootstrapEnv(async () => undefined, { error: () => undefined, exit: vi.fn() });
    expect(process.exit).toBe(before);
  });
});
