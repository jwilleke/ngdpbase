/**
 * #1627: the answers to the setup decisions reach the installer, and the
 * success page learns whether the admin asked to enrol a passkey.
 */
import InstallRoutes from '../InstallRoutes';

const processInstallation = vi.fn();

vi.mock('../../services/InstallService.js', () => ({
  default: class {
    isInstallRequired = vi.fn().mockResolvedValue(true);
    processInstallation = processInstallation;
  }
}));

type Handler = (req: unknown, res: unknown) => Promise<void>;

async function post(body: Record<string, unknown>) {
  const router = new InstallRoutes({ getManager: () => null } as never).getRouter();
  const layer = (router as unknown as { stack: Array<{ route?: { path: string; methods: Record<string, boolean>; stack: Array<{ handle: Handler }> } }> })
    .stack.find((l) => l.route?.path === '/' && l.route.methods.post);
  const res = { render: vi.fn(), redirect: vi.fn() };
  await layer!.route!.stack[0].handle({ body, session: {} }, res);
  return res;
}

describe('POST /install setup decisions (#1627)', () => {
  beforeEach(() => processInstallation.mockReset());

  test('the decision answers from the form go to the installer as they were sent', async () => {
    processInstallation.mockResolvedValue({ success: true, handoff: { enrolPasskey: false } });
    await post({ applicationName: 'W', baseURL: 'https://w.test', decision: { passwordMinLength: '10', encrypt: { general: 'on' } } });
    expect(processInstallation.mock.calls[0][0].decisions).toEqual({ passwordMinLength: '10', encrypt: { general: 'on' } });
  });

  test('a form with no decisions sends none, and skips today as before', async () => {
    processInstallation.mockResolvedValue({ success: true, handoff: { enrolPasskey: false } });
    await post({ applicationName: 'W', baseURL: 'https://w.test' });
    expect(processInstallation.mock.calls[0][0].decisions).toBeUndefined();
  });

  test('the success page is told when the admin chose to enrol a passkey now', async () => {
    processInstallation.mockResolvedValue({ success: true, handoff: { enrolPasskey: true } });
    const res = await post({ applicationName: 'W', baseURL: 'https://w.test', decision: { adminSecondFactor: 'now' } });
    expect(res.render).toHaveBeenCalledWith('install-success', expect.objectContaining({ enrolPasskey: true }));
  });

  test('a refused decision sends the admin back to the form with the reason', async () => {
    processInstallation.mockResolvedValue({ success: false, error: 'Password minimum length must be a whole number from 6 to 128' });
    const res = await post({ applicationName: 'W', baseURL: 'https://w.test', decision: { passwordMinLength: '3' } });
    expect(res.redirect).toHaveBeenCalledWith('/install');
    expect(res.render).not.toHaveBeenCalled();
  });
});
