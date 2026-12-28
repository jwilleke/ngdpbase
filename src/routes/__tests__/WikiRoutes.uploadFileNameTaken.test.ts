/**
 * #3246: a second file of a name the place already holds is a 409 with the
 * sentence the dialog shows, as a file that could not be checked is a 422.
 */
import WikiRoutes from '../WikiRoutes';
import { FileNameTaken } from '../../utils/sameFileName';

const SAYS = 'A file named "Policy.pdf" is already in the public place. Rename or delete the first file, then upload this one again.';

function routesWith(put: ReturnType<typeof vi.fn>) {
  const files = { placeForKey: vi.fn().mockResolvedValue({ kind: 'public' }), put };
  const managers: Record<string, unknown> = { FileManager: files };
  return new WikiRoutes({ getManager: vi.fn((n: string) => managers[n] ?? null) });
}
const res = () => ({ status: vi.fn().mockReturnThis(), json: vi.fn().mockReturnThis(), send: vi.fn().mockReturnThis() });
const req = () => ({
  params: {}, session: {}, path: '/files/upload', headers: {}, query: {}, get: vi.fn(),
  userContext: { username: 'ed', roles: ['editor'], isAuthenticated: true },
  body: { place: 'public' },
  file: { buffer: Buffer.from('x'), originalname: 'Policy.pdf', mimetype: 'application/pdf', size: 1 }
});

describe('POST /files/upload when the name is taken (#3246)', () => {
  test('answers 409 with { success: false, error: message }', async () => {
    const routes = routesWith(vi.fn().mockRejectedValue(new FileNameTaken(SAYS)));
    const r = res();
    await routes.uploadFile(req() as never, r as never);
    expect(r.status).toHaveBeenCalledWith(409);
    expect(r.json).toHaveBeenCalledWith({ success: false, error: SAYS });
  });
});
