/**
 * #2663 — the "How we reach you" routes: adding an address and confirming
 * the link sent to it. Each needs `account-security`, so a stale sign-in is
 * asked to step up and nothing is sent or written. The GET of the link shows
 * a Confirm button and changes nothing; the POST confirms. ChannelManager is
 * a stand-in; its own rules are pinned in ChannelManager.addresses.test.ts.
 */
import express, { type NextFunction, type Request, type Response } from 'express';
import request from 'supertest';
import WikiRoutes from '../WikiRoutes';
import { ChannelRefused } from '../../managers/ChannelManager';
import { csrfMiddleware } from '../../middleware/csrf';
import { TEST_CSRF_TOKEN } from '../../middleware/__tests__/__fixtures__/csrfTestHelpers';

describe('/profile/channels routes (#2663)', () => {
  let fresh: Set<string>;
  let sessions: Record<string, Record<string, unknown>>;
  let pending: Record<string, { channel: string; address: string; username: string }>;
  let channels: {
    sendVerification: ReturnType<typeof vi.fn>;
    peekVerification: (t: string) => { channel: string; address: string; username: string } | null;
    confirmVerification: ReturnType<typeof vi.fn>;
    confirmCarriedOver: ReturnType<typeof vi.fn>;
    setConsent: ReturnType<typeof vi.fn>;
    setSignInChannel: ReturnType<typeof vi.fn>;
    setDelivery: ReturnType<typeof vi.fn>;
  };
  let app: express.Application;

  beforeEach(() => {
    fresh = new Set(['molly', 'sam']);
    sessions = { molly: { csrfToken: TEST_CSRF_TOKEN }, sam: { csrfToken: TEST_CSRF_TOKEN } };
    pending = { 'tok-molly': { channel: 'email', address: 'molly@example.org', username: 'molly' } };
    channels = {
      sendVerification: vi.fn().mockResolvedValue('sent'),
      peekVerification: (t: string) => pending[t] ?? null,
      confirmVerification: vi.fn().mockResolvedValue({ ok: true, id: 'row-1' }),
      confirmCarriedOver: vi.fn().mockResolvedValue({ ok: true }),
      setConsent: vi.fn().mockResolvedValue({ ok: true }),
      setSignInChannel: vi.fn().mockResolvedValue(undefined),
      setDelivery: vi.fn().mockResolvedValue(undefined)
    };
    const managers: Record<string, unknown> = {
      ChannelManager: channels,
      ConfigurationManager: { getProperty: (_k: string, d: unknown) => d },
      AuthManager: {
        askForFreshSignIn: () => Promise.resolve({ permission: 'account-security', delegated: false, error: 'A fresh sign-in is needed', reauth: { url: '/reauth' } })
      },
      AuditManager: { logAuditEvent: () => Promise.resolve('evt') }
    };
    const routes = new WikiRoutes({ getManager: (n: string) => managers[n] ?? null });
    vi.spyOn(routes, 'createWikiContext').mockImplementation((req: Request) => {
      const userContext = req.userContext as unknown as { username: string };
      return {
        userContext,
        hasPermission: (p: string) => Promise.resolve((p === 'account-security' && fresh.has(userContext.username)) || p === 'profile-manage' || (p === 'identity-manage' && userContext.username === 'adm')),
        holdsPermission: (p: string) => Promise.resolve(p === 'account-security' || p === 'profile-manage')
      } as never;
    });
    vi.spyOn(routes, 'getCommonTemplateData').mockResolvedValue({});

    app = express();
    app.use(express.urlencoded({ extended: true }));
    app.use((req: Request, res: Response, next: NextFunction) => {
      const username = req.get('x-test-user') ?? 'molly';
      // Two fixed keys, not `sessions[username]`: a header value must not pick a property of the store.
      (req as unknown as { session: unknown }).session = username === 'sam' ? sessions.sam : sessions.molly;
      (req as unknown as { userContext: unknown }).userContext = { username, isAuthenticated: true, roles: ['reader'] };
      res.render = ((view: string, locals: Record<string, unknown>) => { res.json({ view, ...locals }); }) as never;
      next();
    });
    app.use(csrfMiddleware);
    app.post('/profile/channels/address', (req, res) => { void routes.channelAddAddress(req, res); });
    app.get('/profile/channels/verify', (req, res) => { void routes.channelVerifyPage(req, res); });
    app.post('/profile/channels/verify', (req, res) => { void routes.channelVerifyConfirm(req, res); });
    app.post('/profile/channels/confirm', (req, res) => { void routes.channelConfirmCarriedOver(req, res); });
    app.post('/profile/channels/consent', (req, res) => { void routes.channelSetConsent(req, res); });
    app.post('/profile/channels/prefer', (req, res) => { void routes.channelSetPreferred(req, res); });
    app.post('/profile/channels/delivery', (req, res) => { void routes.channelSetDelivery(req, res); });
    app.post('/admin/users/:username/delivery', (req, res) => { void routes.adminSetDelivery(req, res); });
  });

  afterEach(() => vi.restoreAllMocks());

  const add = (address: string, user = 'molly', csrf: string | null = TEST_CSRF_TOKEN) =>
    request(app).post('/profile/channels/address').set('x-test-user', user).type('form').send({ channel: 'email', address, ...(csrf ? { _csrf: csrf } : {}) });

  describe('adding an address', () => {
    test('sends the verification and returns to the section, with no address in the URL', async () => {
      const res = await add('Molly@Example.org').expect(302);
      expect(channels.sendVerification).toHaveBeenCalledTimes(1);
      const [ctx, channel, address] = channels.sendVerification.mock.calls[0] as [{ username: string }, string, string];
      expect([ctx.username, channel, address]).toEqual(['molly', 'email', 'Molly@Example.org']);
      expect(res.headers.location).toMatch(/^\/profile\?success=.+#how-we-reach-you$/);
      expect(res.headers.location.toLowerCase()).not.toContain('example.org');
    });

    test('a stale sign-in is asked to step up, and nothing is sent', async () => {
      fresh.delete('molly');
      const res = await add('molly@example.org');
      expect(res.status).toBe(403);
      expect(channels.sendVerification).not.toHaveBeenCalled();
    });

    test('without the CSRF token nothing is sent', async () => {
      const res = await add('molly@example.org', 'molly', null);
      expect(res.status).toBe(403);
      expect(channels.sendVerification).not.toHaveBeenCalled();
    });

    test.each([
      ['invalid', 'error'], ['unavailable', 'error'], ['throttled', 'error'], ['failed', 'error'], ['refused', 'error']
    ])('an outcome of %s is told as an %s', async (outcome, kind) => {
      channels.sendVerification.mockResolvedValue(outcome);
      const res = await add('molly@example.org').expect(302);
      expect(res.headers.location).toMatch(new RegExp(`^/profile\\?${kind}=.+#how-we-reach-you$`));
    });
  });

  describe('the link', () => {
    test('GET shows the address and a Confirm button, and changes nothing', async () => {
      const res = await request(app).get('/profile/channels/verify?t=tok-molly').expect(200);
      expect(res.body.view).toBe('profile-channel-verify');
      expect(res.body.token).toBe('tok-molly');
      expect(res.body.address).toBe('molly@example.org');
      expect(channels.confirmVerification).not.toHaveBeenCalled();
      expect(res.headers['cache-control']).toBe('no-store');
    });

    test('GET of a link that is unknown, or another account\'s, shows no address', async () => {
      for (const [t, user] of [['nope', 'molly'], ['tok-molly', 'sam']]) {
        const res = await request(app).get(`/profile/channels/verify?t=${t}`).set('x-test-user', user).expect(200);
        expect(res.body.address).toBeNull();
        expect(res.body.token).toBe('');
      }
    });

    test('GET with a stale sign-in is asked to step up first', async () => {
      fresh.delete('molly');
      const res = await request(app).get('/profile/channels/verify?t=tok-molly');
      expect(res.status).toBe(403);
    });

    test('POST confirms, by the signed-in person, and returns to the section', async () => {
      const res = await request(app).post('/profile/channels/verify').type('form').send({ t: 'tok-molly', _csrf: TEST_CSRF_TOKEN }).expect(302);
      expect(channels.confirmVerification).toHaveBeenCalledTimes(1);
      const [ctx, token] = channels.confirmVerification.mock.calls[0] as [{ username: string }, string];
      expect([ctx.username, token]).toEqual(['molly', 'tok-molly']);
      expect(res.headers.location).toMatch(/^\/profile\?success=.+#how-we-reach-you$/);
    });

    test('POST that is refused tells the reason it was given, and nothing else', async () => {
      channels.confirmVerification.mockResolvedValue({ ok: false, reason: 'This address cannot be used. Use another.' });
      const res = await request(app).post('/profile/channels/verify').type('form').send({ t: 'tok-molly', _csrf: TEST_CSRF_TOKEN }).expect(302);
      expect(decodeURIComponent(res.headers.location)).toContain('error=This address cannot be used. Use another.');
    });

    test('POST without the CSRF token, or with a stale sign-in, confirms nothing', async () => {
      expect((await request(app).post('/profile/channels/verify').type('form').send({ t: 'tok-molly' })).status).toBe(403);
      fresh.delete('molly');
      expect((await request(app).post('/profile/channels/verify').type('form').send({ t: 'tok-molly', _csrf: TEST_CSRF_TOKEN })).status).toBe(403);
      expect(channels.confirmVerification).not.toHaveBeenCalled();
    });
  });

  describe('confirming a carried-over address', () => {
    const confirm = (body: Record<string, string>, user = 'molly') =>
      request(app).post('/profile/channels/confirm').set('x-test-user', user).type('form').send({ _csrf: TEST_CSRF_TOKEN, ...body });

    test('passes the row, or the account email, and the wording shown', async () => {
      for (const which of ['row-old', 'account']) {
        const res = await confirm({ which, document: 'channel-signin-link-consent', version: '2' }).expect(302);
        expect(res.headers.location).toMatch(/^\/profile\?success=.+#how-we-reach-you$/);
      }
      expect(channels.confirmCarriedOver.mock.calls.map(([ctx, which, seen]) => [(ctx as { username: string }).username, which, seen])).toEqual([
        ['molly', 'row-old', [{ id: 'channel-signin-link-consent', version: '2' }]],
        ['molly', 'account', [{ id: 'channel-signin-link-consent', version: '2' }]]
      ]);
    });

    test('a refusal tells its reason', async () => {
      channels.confirmCarriedOver.mockResolvedValue({ ok: false, reason: 'The wording changed while you were reading. Read it again.' });
      const res = await confirm({ which: 'row-old', document: 'd', version: '1' }).expect(302);
      expect(decodeURIComponent(res.headers.location)).toContain('error=The wording changed while you were reading. Read it again.');
    });

    test('a stale sign-in is asked to step up, and nothing is confirmed', async () => {
      fresh.delete('molly');
      expect((await confirm({ which: 'account', document: 'd', version: '1' })).status).toBe(403);
      expect(channels.confirmCarriedOver).not.toHaveBeenCalled();
    });
  });

  describe('turning a purpose on or off', () => {
    const post = (body: Record<string, string>) =>
      request(app).post('/profile/channels/consent').type('form').send({ _csrf: TEST_CSRF_TOKEN, ...body });

    test('notices need no fresh sign-in: on passes the wording shown, off passes none', async () => {
      fresh.delete('molly');
      await post({ which: 'row-a', purpose: 'notice', action: 'on', document: 'channel-notice-consent', version: '3', agree: 'yes' }).expect(302);
      await post({ which: 'row-a', purpose: 'notice', action: 'off' }).expect(302);
      expect(channels.setConsent.mock.calls.map(([ctx, ...rest]) => [(ctx as { username: string }).username, ...rest])).toEqual([
        ['molly', 'row-a', 'notice', true, [{ id: 'channel-notice-consent', version: '3' }]],
        ['molly', 'row-a', 'notice', false, []]
      ]);
    });

    test('turning on without ticking the agreement records nothing', async () => {
      const res = await post({ which: 'row-a', purpose: 'notice', action: 'on', document: 'channel-notice-consent', version: '3' }).expect(302);
      expect(res.headers.location).toMatch(/^\/profile\?error=.+#how-we-reach-you$/);
      expect(channels.setConsent).not.toHaveBeenCalled();
    });

    test('sign-in links change where a sign-in link goes, so a stale sign-in is asked to step up', async () => {
      fresh.delete('molly');
      for (const action of ['on', 'off']) {
        expect((await post({ which: 'row-a', purpose: 'signin-link', action, document: 'd', version: '1', agree: 'yes' })).status).toBe(403);
      }
      expect(channels.setConsent).not.toHaveBeenCalled();
    });

    test('a refusal, such as the last way in, tells its reason', async () => {
      channels.setConsent.mockResolvedValue({ ok: false, reason: 'This is the last way into the account; add another before turning it off.' });
      const res = await post({ which: 'row-a', purpose: 'signin-link', action: 'off' }).expect(302);
      expect(decodeURIComponent(res.headers.location)).toContain('error=This is the last way into the account; add another before turning it off.');
    });
  });

  describe('choosing the preferred sign-in address (D2)', () => {
    const prefer = (body: Record<string, string>) =>
      request(app).post('/profile/channels/prefer').type('form').send(body);

    test('passes the row chosen, by the signed-in person, and returns to the section', async () => {
      const res = await prefer({ _csrf: TEST_CSRF_TOKEN, which: 'row-b' }).expect(302);
      expect(channels.setSignInChannel.mock.calls.map(([ctx, which]) => [(ctx as { username: string }).username, which])).toEqual([['molly', 'row-b']]);
      expect(res.headers.location).toMatch(/^\/profile\?success=.+#how-we-reach-you$/);
    });

    test('changes where a sign-in link goes, so a stale sign-in is asked to step up, and nothing changes', async () => {
      fresh.delete('molly');
      expect((await prefer({ _csrf: TEST_CSRF_TOKEN, which: 'row-b' })).status).toBe(403);
      expect(channels.setSignInChannel).not.toHaveBeenCalled();
    });

    test('without the CSRF token nothing changes', async () => {
      expect((await prefer({ which: 'row-b' })).status).toBe(403);
      expect(channels.setSignInChannel).not.toHaveBeenCalled();
    });

    test('a row that is off for sign-in links gets an error redirect (#2704)', async () => {
      channels.setSignInChannel.mockRejectedValue(new ChannelRefused('Turn sign-in links on for that address first'));
      const res = await prefer({ _csrf: TEST_CSRF_TOKEN, which: 'row-off' }).expect(302);
      expect(decodeURIComponent(res.headers.location)).toContain('error=Turn sign-in links on for that address first');
      expect(res.headers.location).not.toContain('success=');
    });

    test('a refusal tells its reason', async () => {
      channels.setSignInChannel.mockRejectedValue(new ChannelRefused('That is not one of your addresses'));
      const res = await prefer({ _csrf: TEST_CSRF_TOKEN, which: 'row-x' }).expect(302);
      expect(decodeURIComponent(res.headers.location)).toContain('error=That is not one of your addresses');
    });
  });

  describe('choosing how a document is delivered (#1969)', () => {
    const deliver = (body: Record<string, string | string[]>) =>
      request(app).post('/profile/channels/delivery').type('form').send(body);

    test('saves the methods ticked, for the signed-in person, and returns to the section', async () => {
      const res = await deliver({ _csrf: TEST_CSRF_TOKEN, method: ['email', 'mail'] }).expect(302);
      expect(channels.setDelivery.mock.calls.map(([ctx, who, methods]) => [(ctx as { username: string }).username, who, methods])).toEqual([['molly', 'molly', ['email', 'mail']]]);
      expect(res.headers.location).toMatch(/^\/profile\?success=.+#how-we-reach-you$/);
    });

    test('one method ticked arrives as a single value and is saved as a list', async () => {
      await deliver({ _csrf: TEST_CSRF_TOKEN, method: 'mail' }).expect(302);
      expect(channels.setDelivery.mock.calls[0][2]).toEqual(['mail']);
    });

    test('nothing ticked clears the choice', async () => {
      await deliver({ _csrf: TEST_CSRF_TOKEN }).expect(302);
      expect(channels.setDelivery.mock.calls[0][2]).toEqual([]);
    });

    test('a refusal tells its reason and says nothing was saved', async () => {
      channels.setDelivery.mockRejectedValue(new ChannelRefused('Add a postal address first, to have documents sent by postal mail'));
      const res = await deliver({ _csrf: TEST_CSRF_TOKEN, method: 'mail' }).expect(302);
      expect(decodeURIComponent(res.headers.location)).toContain('error=Add a postal address first, to have documents sent by postal mail');
      expect(res.headers.location).not.toContain('success=');
    });

    test('without the CSRF token nothing changes', async () => {
      expect((await deliver({ method: 'email' })).status).toBe(403);
      expect(channels.setDelivery).not.toHaveBeenCalled();
    });
  });

  describe('an administrator choosing for another person (#1969)', () => {
    const adminDeliver = (user: string, who: string, body: Record<string, string | string[]>) =>
      request(app).post(`/admin/users/${who}/delivery`).set('x-test-user', user).type('form').send(body);

    test('saves for the person named, not the administrator, and returns to that person\'s edit page', async () => {
      const res = await adminDeliver('adm', 'molly', { _csrf: TEST_CSRF_TOKEN, method: 'mail' }).expect(302);
      expect(channels.setDelivery.mock.calls.map(([ctx, who, methods]) => [(ctx as { username: string }).username, who, methods])).toEqual([['adm', 'molly', ['mail']]]);
      expect(res.headers.location).toMatch(/^\/admin\/users\/molly\/edit\?success=.+#delivery$/);
    });

    test('someone who may not manage identities is refused, and nothing is saved', async () => {
      expect((await adminDeliver('sam', 'molly', { _csrf: TEST_CSRF_TOKEN, method: 'mail' })).status).toBe(403);
      expect(channels.setDelivery).not.toHaveBeenCalled();
    });

    test('a refusal tells its reason on that person\'s edit page', async () => {
      channels.setDelivery.mockRejectedValue(new ChannelRefused('Add a postal address first, to have documents sent by postal mail'));
      const res = await adminDeliver('adm', 'molly', { _csrf: TEST_CSRF_TOKEN, method: 'mail' }).expect(302);
      expect(decodeURIComponent(res.headers.location)).toMatch(/^\/admin\/users\/molly\/edit\?error=Add a postal address first.*#delivery$/);
    });
  });
});
