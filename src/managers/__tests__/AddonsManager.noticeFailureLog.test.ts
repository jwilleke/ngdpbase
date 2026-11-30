import Engine from '../../core/Engine';
import logger from '../../utils/logger';

/** #2595: logging a lost notice must never throw, whatever the rejection value is. */
describe('AddonsManager.logNoticeFailure (#2595)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  test('a rejection value that cannot be turned into a string is still logged and does not throw', async () => {
    const mod = await import('../AddonsManager');
    const AddonsManager = (mod.default ?? mod) as unknown as new (e: unknown) => {
      logNoticeFailure(title: string, err: unknown): void;
    };
    const manager = new AddonsManager(new Engine());

    expect(() => manager.logNoticeFailure('Add-on install (calendar)', Object.create(null))).not.toThrow();

    const errors = (logger.error as unknown as ReturnType<typeof vi.fn>).mock.calls.map((c) => String(c[0]));
    expect(errors.some((m) => m.includes("admin notice 'Add-on install (calendar)' was not delivered"))).toBe(true);
  });
});
