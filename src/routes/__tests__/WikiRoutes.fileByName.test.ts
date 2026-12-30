/**
 * GET /files/public/:name and /files/vault/:owner/:vault/:name (#1854, fifth
 * step): a file served by its place and name. The place is in the path, since
 * a name is unique only within one; the name is URL-encoded.
 *
 * FileManager is a stand-in that holds the read rule: it answers a name only
 * for a reader it lets read the file. So a file the route serves is one
 * FileManager answered, and a reader it refuses gets the same answer as a
 * name with no file: the route says nothing about which names exist. The
 * bytes go out the way /attachments/:id sends them, headers included.
 */
import request from 'supertest';
import WikiRoutes from '../WikiRoutes';
import { buildTestApp } from './__fixtures__/buildTestApp';
import { policyShaped } from './__fixtures__/policyShaped';
import { withAttachmentRead } from './__fixtures__/withAttachmentRead';
import type { FilePlace } from '../../types/File';

vi.mock('../../utils/logger', () => ({
  default: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }
}));

import logger from '../../utils/logger';

interface Stored { id: string; filename: string; type: string; bytes: Buffer; place: FilePlace; readers: string[] }

const PUBLIC: FilePlace = { kind: 'public' };
const MOLLY_PHR: FilePlace = { kind: 'vault', owner: 'molly', vault: 'phr' };

const samePlace = (a: FilePlace, b: FilePlace) => JSON.stringify(a) === JSON.stringify(b);

describe('a file served by place and name (#1854)', () => {
  let stored: Stored[];
  let user: { username: string; isAuthenticated: boolean; roles: string[] };
  let findByName: ReturnType<typeof vi.fn>;

  const file = (id: string, filename: string, type: string, place: FilePlace = PUBLIC, readers = ['molly', 'bob']): Stored =>
    ({ id, filename, type, bytes: Buffer.from(`bytes of ${filename}`), place, readers });

  const appFor = () => {
    findByName = vi.fn(async (name: string, ctx: { username: string }, place?: FilePlace) =>
      stored
        .filter((f) => f.filename === name && f.readers.includes(ctx.username) && (!place || samePlace(f.place, place)))
        .map((f) => ({ id: f.id, filename: f.filename, place: f.place })));
    const byId = (id: string) => stored.find((f) => f.id === id);
    const managers: Record<string, unknown> = {
      ConfigurationManager: { getProperty: vi.fn((_key: string, def: unknown) => def) },
      PolicyDecisionPoint: { permits: vi.fn(policyShaped) },
      FileManager: { findByName, hasRecord: async () => false },
      AttachmentManager: {
        getPrivateStoreAttachment: vi.fn(async () => null),
        getAttachmentMetadata: vi.fn(async () => null),
        getAttachment: vi.fn(async (id: string) => {
          const f = byId(id);
          return f ? { buffer: f.bytes, metadata: { name: f.filename, encodingFormat: f.type, contentSize: f.bytes.length } } : null;
        })
      }
    };
    const engine = { getManager: vi.fn((name: string) => managers[name] ?? null) };
    withAttachmentRead(managers.AttachmentManager, engine);
    const app = buildTestApp({ userContext: () => user });
    new WikiRoutes(engine).registerRoutes(app);
    return app;
  };

  beforeEach(() => {
    vi.mocked(logger.info).mockClear();
    user = { username: 'bob', isAuthenticated: true, roles: ['reader'] };
    stored = [
      file('pub1', 'Annual Report.pdf', 'application/pdf'),
      file('pub2', 'R&D #1 100%.txt', 'text/plain'),
      file('vlt1', 'labs.pdf', 'application/pdf', MOLLY_PHR, ['molly'])
    ];
  });

  test('a reader who may read the file gets its bytes, the place and name passed to FileManager', async () => {
    const res = await request(appFor()).get('/files/public/Annual%20Report.pdf');
    expect(res.status).toBe(200);
    expect(res.body.toString()).toBe('bytes of Annual Report.pdf');
    expect(findByName).toHaveBeenCalledWith('Annual Report.pdf', expect.objectContaining({ username: 'bob' }), PUBLIC);
  });

  test('the name is URL-encoded: a name with &, # and % is found', async () => {
    const res = await request(appFor()).get(`/files/public/${encodeURIComponent('R&D #1 100%.txt')}`);
    expect(res.status).toBe(200);
    expect(res.text).toBe('bytes of R&D #1 100%.txt');
  });

  test('a vault file is served to a reader FileManager lets read it', async () => {
    user = { username: 'molly', isAuthenticated: true, roles: ['editor'] };
    const res = await request(appFor()).get('/files/vault/molly/phr/labs.pdf');
    expect(res.status).toBe(200);
    expect(findByName).toHaveBeenCalledWith('labs.pdf', expect.objectContaining({ username: 'molly' }), MOLLY_PHR);
  });

  test('a reader who may not read it gets the same status and body as for a missing name', async () => {
    const app = appFor();
    const refused = await request(app).get('/files/vault/molly/phr/labs.pdf');
    const missing = await request(app).get('/files/vault/molly/phr/no-such.pdf');
    const missingPublic = await request(app).get('/files/public/no-such.pdf');
    expect(refused.status).toBe(404);
    expect([refused.status, refused.text]).toEqual([missing.status, missing.text]);
    expect([refused.status, refused.text]).toEqual([missingPublic.status, missingPublic.text]);
    expect(refused.text).not.toContain('labs');
  });

  test('the same name in another place is not served from this one', async () => {
    stored.push(file('pub3', 'labs.pdf', 'application/pdf', PUBLIC));
    const res = await request(appFor()).get('/files/vault/molly/phr/labs.pdf');
    expect(res.status).toBe(404);
  });

  test.each([
    ['page.html', 'text/html', '<script>alert(1)</script>'],
    ['drawing.svg', 'image/svg+xml', '<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>']
  ])('an uploaded %s is served by name sandboxed, with the headers /attachments/:id sends', async (name, type, body) => {
    stored.push({ ...file('x1', name, type), bytes: Buffer.from(body) });
    const app = appFor();
    const byName = await request(app).get(`/files/public/${name}`);
    const byId = await request(app).get('/attachments/x1');
    expect(byName.status).toBe(200);
    expect(byName.headers['content-security-policy']).toBe('sandbox');
    expect(byName.headers['content-disposition']).toBe(`inline; filename="${name}"`);
    const drop = (h: Record<string, string>) => {
      const { date: _date, etag: _etag, ...rest } = h;
      return rest;
    };
    expect(drop(byName.headers)).toEqual(drop(byId.headers));
  });

  test('a public file whose name has a quote gets the cleaned name in Content-Disposition, as a vault file does', async () => {
    stored.push(file('q1', 'say "hi".txt', 'text/plain'));
    const app = appFor();
    const byName = await request(app).get('/files/public/say%20%22hi%22.txt');
    const byId = await request(app).get('/attachments/q1');
    expect(byName.status).toBe(200);
    expect(byName.headers['content-disposition']).toBe('inline; filename="say _hi_.txt"');
    expect(byId.headers['content-disposition']).toBe('inline; filename="say _hi_.txt"');
  });

  test('logs a file served and a name not found by place, never the name', async () => {
    const app = appFor();
    await request(app).get('/files/public/Annual%20Report.pdf');
    await request(app).get('/files/vault/molly/phr/labs.pdf');
    expect(logger.info).toHaveBeenCalledWith('📎 file by name: served place=public id=pub1');
    expect(logger.info).toHaveBeenCalledWith('📎 file by name: not found place=vault:molly/phr');
    expect(JSON.stringify(vi.mocked(logger.info).mock.calls)).not.toContain('labs.pdf');
  });
});
