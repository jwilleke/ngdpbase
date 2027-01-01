/**
 * #2166: what the cleaner could not check reaches the person who uploaded the
 * file: the upload and replace answers carry `warnings` beside `cleaned`.
 */
import WikiRoutes from '../WikiRoutes';

const KEPT = { identifier: 'id-1', name: 'locked.xlsx', url: '/files/public/locked.xlsx', encodingFormat: 'application/vnd.ms-excel' };

function routesWith(files: Record<string, unknown>) {
  const managers: Record<string, unknown> = { FileManager: { placeForKey: vi.fn().mockResolvedValue({ kind: 'public' }), filesAreRecords: () => true, ...files } };
  return new WikiRoutes({ getManager: vi.fn((n: string) => managers[n] ?? null) });
}
const res = () => ({ status: vi.fn().mockReturnThis(), json: vi.fn().mockReturnThis(), send: vi.fn().mockReturnThis() });
const req = (path: string) => ({
  params: {}, session: {}, path, headers: {}, query: {}, get: vi.fn(),
  userContext: { username: 'ed', roles: ['editor'], isAuthenticated: true },
  body: { place: 'public' },
  file: { buffer: Buffer.from('x'), originalname: 'locked.xlsx', mimetype: 'application/vnd.ms-excel', size: 1 }
});

describe('the upload answer carries what was not checked (#2166)', () => {
  test('POST /files/upload: the warnings from put are in the answer', async () => {
    const put = vi.fn().mockResolvedValue({ ...KEPT, warnings: ['Its formulas were not checked: it is password-protected.'] });
    const r = res();
    await routesWith({ put }).uploadFile(req('/files/upload'), r);
    expect(r.json).toHaveBeenCalledWith(expect.objectContaining({ success: true, cleaned: [], warnings: ['Its formulas were not checked: it is password-protected.'] }));
  });

  test('POST /files/upload: the name the original was kept under is in the answer (#2166)', async () => {
    const put = vi.fn().mockResolvedValue({ ...KEPT, originalKept: 'locked (original).xlsx' });
    const r = res();
    await routesWith({ put }).uploadFile(req('/files/upload'), r);
    expect(r.json).toHaveBeenCalledWith(expect.objectContaining({ success: true, originalKept: 'locked (original).xlsx' }));
  });

  test('POST /files/upload: with none, the answer has an empty list', async () => {
    const r = res();
    await routesWith({ put: vi.fn().mockResolvedValue(KEPT) }).uploadFile(req('/files/upload'), r);
    expect(r.json).toHaveBeenCalledWith(expect.objectContaining({ warnings: [] }));
  });

  test('POST /files/replace: the warnings from replace are in the answer', async () => {
    const replace = vi.fn().mockResolvedValue({ ...KEPT, warnings: ['Its formulas were not checked: it is password-protected.'] });
    const r = res();
    await routesWith({ replace }).replaceFile(req('/files/replace'), r);
    expect(r.json).toHaveBeenCalledWith(expect.objectContaining({ success: true, warnings: ['Its formulas were not checked: it is password-protected.'] }));
  });
});
