import { checkApp, checkKnownWrites, checkRouteFile, knownWriteRoutes, run } from '../check-signed-out-writes';
import { addonDeclarations, collectRoutes, type RouteRecord } from '../route-inventory';
import { declareAddonSignedOutWrite, resetSignedOutWrites, signedOutWriteReason } from '../../src/security/signedOutWrites';

const GATE = '  app.use(signedOutWriteGate(engine));';

describe('check-signed-out-writes (#2298)', () => {
  test('the repository passes', () => {
    expect(run()).toEqual([]);
  });

  test('an app.ts without the gate fails', () => {
    expect(checkApp('app.use(x);')[0].detail).toMatch(/not registered/);
  });

  test('a route registered before the gate is named', () => {
    const src = ["app.post('/sneaky', h);", GATE, 'app.post(CSP_REPORT_PATH, ...h);', 'app.post(OUTSIDE_CALLBACK_PATH, r);', 'app.use(OIDC_MOUNT, m);'].join('\n');
    const v = checkApp(src);
    expect(v).toHaveLength(1);
    expect(v[0]).toMatchObject({ file: 'src/app.ts', line: 1 });
    expect(v[0].detail).toContain("app.post('/sneaky', h)");
  });

  test.each([
    ['app.use(zzRouter);'],
    ['app.use(zzMount, zzRouter);'],
    ['app\n  .post(\'/zz\', h);'],
    ['app?.put(\'/zz\', h);'],
    ['app.propfind(\'/zz\', h);'],
    ['app.route(\'/zz\').post(h);']
  ])('a pre-gate registration written as %s is named', (line) => {
    const src = [line, GATE, 'app.post(CSP_REPORT_PATH, ...h);', 'app.post(OUTSIDE_CALLBACK_PATH, r);', 'app.use(OIDC_MOUNT, m);'].join('\n');
    expect(checkApp(src).length).toBeGreaterThan(0);
  });

  test.each([
    ["apiRouter.post('/x', h);"],
    ["express.Router().post('/x', h);"],
    ["engine.app?.post('/x', h);"],
    ["router.search('/x', h);"]
  ])('a write route written as %s in an unknown file is named', (src) => {
    expect(checkRouteFile('src/newthing/Routes.ts', src)).toHaveLength(1);
  });

  test('the listed pre-gate registrations pass, and a stale entry is refused', () => {
    expect(checkApp(['app.use(OIDC_MOUNT, m);', 'app.post(OUTSIDE_CALLBACK_PATH, r);', 'app.post(CSP_REPORT_PATH, ...h);', GATE].join('\n'))).toEqual([]);
    expect(checkApp(GATE).map((v) => v.detail).join()).toMatch(/no longer registers/);
  });

  test('a write route in an unknown file is named, an add-on route module is not', () => {
    const src = "router.post('/x', h);\n";
    expect(checkRouteFile('src/newthing/Routes.ts', src)[0]).toMatchObject({ file: 'src/newthing/Routes.ts', line: 1 });
    expect(checkRouteFile('addons/forms/routes/api.ts', src)).toEqual([]);
    expect(checkRouteFile('src/routes/WikiRoutes.ts', src)).toEqual([]);
    expect(checkRouteFile('src/newthing/Routes.ts', "// router.post('/x', h);\n")).toEqual([]);
  });
});

describe('an unlisted write route is named wherever it is registered (#2315)', () => {
  const route = (over: Partial<RouteRecord>): RouteRecord => ({ method: 'POST', path: '/x', handler: '(inline)', origin: 'core', file: 'src/routes/WikiRoutes.ts', line: 1, ...over });
  let current: RouteRecord[] = [];
  beforeAll(async () => {
    current = await collectRoutes();
    for (const d of addonDeclarations()) declareAddonSignedOutWrite(d.slug, { method: d.method as 'POST', path: d.path, reason: d.reason });
  }, 60_000);
  afterAll(() => resetSignedOutWrites());
  const listed = (m: string, p: string): boolean => signedOutWriteReason(m, p.replace(/:[A-Za-z]+/g, 'x')) !== null;

  test('the routes registered today pass against the committed list', () => {
    expect(checkKnownWrites(current, knownWriteRoutes(), listed)).toEqual([]);
  });

  test('a POST added inside WikiRoutes.registerRoutes under an existing /api/ prefix is named, with its file and line', () => {
    const added = route({ path: '/api/admin/verify2315', line: 4321 });
    const v = checkKnownWrites([...current, added], knownWriteRoutes(), listed);
    expect(v).toHaveLength(1);
    expect(v[0]).toMatchObject({ file: 'src/routes/WikiRoutes.ts', line: 4321 });
    expect(v[0].detail).toContain('POST /api/admin/verify2315');
  });

  test('a route added in an add-on is named', () => {
    const added = route({ path: '/api/forms/verify2315', origin: 'addon:forms', file: 'addons/forms/routes/api.ts', line: 9 });
    const v = checkKnownWrites([...current, added], knownWriteRoutes(), listed);
    expect(v).toHaveLength(1);
    expect(v[0]).toMatchObject({ file: 'addons/forms/routes/api.ts', line: 9 });
  });

  test('a route on the signed-out list, or one already known, passes', () => {
    expect(checkKnownWrites([...current, route({ path: '/contact' })], knownWriteRoutes(), listed)).toEqual([]);
    expect(checkKnownWrites([...current, route({ path: '/api/admin/verify2315' })], [...knownWriteRoutes(), 'POST /api/admin/verify2315'], listed)).toEqual([]);
  });

  test('a known route that is no longer registered is named, so the list cannot outlive its routes', () => {
    const v = checkKnownWrites(current, [...knownWriteRoutes(), 'POST /api/gone/route'], listed);
    expect(v).toHaveLength(1);
    expect(v[0].detail).toContain('POST /api/gone/route');
  });

  test('reads and the routes registered ahead of the gate are not held to the list', () => {
    const extra = [route({ method: 'GET', path: '/api/admin/verify2315' }), route({ path: '/oidc/*', origin: 'app (before the gate)', file: 'src/app.ts', line: 0 })];
    expect(checkKnownWrites([...current, ...extra], knownWriteRoutes(), listed)).toEqual([]);
  });
});

