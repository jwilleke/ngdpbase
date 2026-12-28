
/**
 * Public read-only journal routes.
 * Mounted at /journal in register().
 *
 * Endpoints:
 *   GET /journal                — timeline (own entries)
 *   GET /journal/tag/:tag       — filter by tag
 *   GET /journal/mood/:mood     — filter by mood
 *   GET /journal/:slug          — view single entry
 */

import type { Router, Request, Response } from 'express';
import type { AddonHost } from '../../../dist/src/utils/addonHost.js';
import type { WikiEngine } from '../../../dist/src/types/WikiEngine.js';
import type { UserContext } from '../../../dist/src/context/WikiContext.js';
import type JournalDataManager from '../managers/JournalDataManager.js';
import type RenderingManager from '../../../dist/src/managers/RenderingManager.js';
import type AttachmentManager from '../../../dist/src/managers/AttachmentManager.js';
import type PageManager from '../../../dist/src/managers/PageManager.js';
import type UserManager from '../../../dist/src/managers/UserManager.js';
import { mayOnEntry, mayShowOnEntry } from './helpers.js';

export default function publicRoutes(engine: WikiEngine, _config: Record<string, unknown>, host: AddonHost): Router {
  const { ApiContext, ApiError, sendApiError, plainRouteError } = host;
  const router = engine.createRouter();

  function jdm(): JournalDataManager | undefined {
    return engine.getManager<JournalDataManager>('JournalDataManager');
  }

  function um(): UserManager | undefined {
    return engine.getManager<UserManager>('UserManager');
  }

  async function getUserPref<T>(username: string, key: string, defaultValue: T): Promise<T> {
    const user = await um()?.getUser(username);
    const prefs = (user?.preferences ?? {}) as Record<string, unknown>;
    return key in prefs ? (prefs[key] as T) : defaultValue;
  }

  function sp(v: string | string[] | undefined): string {
    return Array.isArray(v) ? (v[0] ?? '') : (v ?? '');
  }

  function handleError(err: unknown, req: Request, res: Response): void {
    if (err instanceof ApiError) {
      sendApiError(res, err, 'text');
      return;
    }
    // #2494: the full error goes to the server log; the person reads one plain sentence.
    res.status(500).send(plainRouteError(req, err, 'The journal could not be shown. Try again in a moment.'));
  }

  // #800 — read methods are now async (query SearchManager + PageManager on
  // demand; the legacy on-disk sidecar is retired). Helper composes the four
  // sidebar-data queries in parallel; route handlers `await buildSidebarData(...)`.
  async function buildSidebarData(username: string, requester: UserContext, streakVisible = true): Promise<{ moodFacets: Array<{mood: string; count: number}>; tagFacets: Array<{tag: string; count: number}>; streak: number; total: number; streakVisible: boolean }> {
    const m = jdm();
    if (!m) return { moodFacets: [], tagFacets: [], streak: 0, total: 0, streakVisible };
    const [moodFacets, tagFacets, streak, total] = await Promise.all([
      m.getMoodFacets(username, requester),
      m.getTagFacets(username, requester),
      m.computeStreak(username, requester),
      m.countByAuthor(username, requester)
    ]);
    return { moodFacets, tagFacets, streak, total, streakVisible };
  }

  // ── GET /journal ─────────────────────────────────────────────────────────────
  router.get('/', (req: Request, res: Response) => {
    void (async () => {
      try {
        const ctx = ApiContext.from(req, engine);
        await ctx.requirePermission('journal-read'); // #1430: policy, not a signed-in check
        ctx.actingUsername();

        const m        = jdm();
        const username = ctx.username!;
        const limit    = parseInt((req.query['limit']  as string | undefined) ?? '20', 10) || 20;
        const offset   = parseInt((req.query['offset'] as string | undefined) ?? '0',  10) || 0;
        const total    = m ? await m.countByAuthor(username, req.userContext) : 0;
        const entries  = m ? await m.listByAuthor(username, req.userContext, { limit, offset }) : [];
        const streakVisible = await getUserPref<boolean>(username, 'journal.streakVisible', true);
        const sidebar  = await buildSidebarData(username, req.userContext, streakVisible);
        const onThisDay = m ? await m.getOnThisDay(username, req.userContext) : [];

        res.render('journal-home', { ...(await engine.templateData?.(req)),
          currentUser: req.userContext,
          entries,
          total,
          limit,
          offset,
          prevOffset:  Math.max(0, offset - limit),
          nextOffset:  offset + limit < total ? offset + limit : null,
          sidebar,
          activeFilter: null,
          activeValue:  null,
          onThisDay
        });
      } catch (err) {
        handleError(err, req, res);
      }
    })();
  });

  // ── GET /journal/tag/:tag ─────────────────────────────────────────────────────
  router.get('/tag/:tag', (req: Request, res: Response) => {
    void (async () => {
      try {
        const ctx = ApiContext.from(req, engine);
        await ctx.requirePermission('journal-read'); // #1430: policy, not a signed-in check
        ctx.actingUsername();

        const m        = jdm();
        const username = ctx.username!;
        const tag      = sp(req.params['tag']);
        const entries  = m ? await m.listByAuthor(username, req.userContext, { tag }) : [];
        const streakVisible = await getUserPref<boolean>(username, 'journal.streakVisible', true);
        const sidebar  = await buildSidebarData(username, req.userContext, streakVisible);

        res.render('journal-by-tag', { ...(await engine.templateData?.(req)),
          currentUser:  req.userContext,
          entries,
          tag,
          total:        entries.length,
          sidebar
        });
      } catch (err) {
        handleError(err, req, res);
      }
    })();
  });

  // ── GET /journal/mood/:mood ───────────────────────────────────────────────────
  router.get('/mood/:mood', (req: Request, res: Response) => {
    void (async () => {
      try {
        const ctx = ApiContext.from(req, engine);
        await ctx.requirePermission('journal-read'); // #1430: policy, not a signed-in check
        ctx.actingUsername();

        const m        = jdm();
        const username = ctx.username!;
        const mood     = sp(req.params['mood']);
        const entries  = m ? await m.listByAuthor(username, req.userContext, { mood }) : [];
        const streakVisible = await getUserPref<boolean>(username, 'journal.streakVisible', true);
        const sidebar  = await buildSidebarData(username, req.userContext, streakVisible);

        res.render('journal-by-mood', { ...(await engine.templateData?.(req)),
          currentUser: req.userContext,
          entries,
          mood,
          total:       entries.length,
          sidebar
        });
      } catch (err) {
        handleError(err, req, res);
      }
    })();
  });

  // ── GET /journal/:slug ───────────────────────────────────────────────────────
  router.get('/:slug', (req: Request, res: Response) => {
    void (async () => {
      try {
        const ctx = ApiContext.from(req, engine);
        await ctx.requirePermission('journal-read'); // #1430: policy, not a signed-in check
        ctx.actingUsername();

        const slug = sp(req.params['slug']);
        const m    = jdm();
        const entry = await m?.getBySlug(slug, req.userContext);

        if (!entry) {
          res.status(404).send('Journal entry not found.');
          return;
        }

        // #1539: the page door — the owner for a private entry, the page's
        // own rules for a public one — not an author-or-admin-role check (P2).
        if (!(await mayOnEntry(engine, req.userContext, entry.name, 'view'))) {
          res.status(403).send('Access denied.');
          return;
        }

        // #1622: the page door's read — page-read is decided there.
        const pm = engine.getManager<PageManager>('PageManager');
        const read = pm ? await pm.readPage(entry.name, req.userContext) : null;
        if (!read?.ok) {
          res.status(404).send('Journal entry page not found.');
          return;
        }
        const page = read.value;

        // Render markdown content
        const rm = engine.getManager<RenderingManager>('RenderingManager');
        const renderedContent = rm
          ? await rm.renderMarkdown(page.content ?? '', entry.name, req.userContext ?? null)
          : `<pre>${page.content ?? ''}</pre>`;

        // Attachments
        const am = engine.getManager<AttachmentManager>('AttachmentManager');
        // #1460: the reader's own private-store files on this entry are merged
        // by the manager, through their context — nobody else's.
        const attachments = am ? await am.getAttachmentsForPage(entry.name, req.userContext) : [];

        const streakVisible = await getUserPref<boolean>(entry.author, 'journal.streakVisible', true);
        const sidebar  = await buildSidebarData(entry.author, req.userContext, streakVisible);

        res.render('journal-entry', { ...(await engine.templateData?.(req)),
          currentUser:     req.userContext,
          entry,
          renderedContent,
          attachments,
          sidebar,
          // #1668: whether to show the Edit link — an affordance, not the door; records nothing.
          canEdit:         await mayShowOnEntry(engine, req.userContext, entry.name, 'edit')
        });
      } catch (err) {
        handleError(err, req, res);
      }
    })();
  });

  return router;
}

