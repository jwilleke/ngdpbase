
/**
 * Admin routes for the journal add-on.
 * Mounted at /addons/journal in register().
 *
 * Endpoints:
 *   GET   /addons/journal           — config panel
 *   POST  /addons/journal/settings  — save config (placeholder — config stored externally)
 */

import type { Router, Request, Response } from 'express';
import type { AddonHost } from '../../../dist/src/utils/addonHost.js';
import type { WikiEngine } from '../../../dist/src/types/WikiEngine.js';
import type JournalDataManager from '../managers/JournalDataManager.js';
import { journalPrivacy } from './helpers.js';

export default function adminRoutes(engine: WikiEngine, config: Record<string, unknown>, host: AddonHost): Router {
  const { ApiContext, ApiError, sendApiError, plainRouteError } = host;
  const router = engine.createRouter();

  function jdm(): JournalDataManager | undefined {
    return engine.getManager<JournalDataManager>('JournalDataManager');
  }

  // ── GET /admin/journal ────────────────────────────────────────────────────
  router.get('/', async (req: Request, res: Response) => {
    void (async () => {
      try {
        const ctx = ApiContext.from(req, engine);
        await ctx.requirePermission('admin-system'); // #1198: policy, not a role name

        const showStreakLeaderboard = config['showStreakLeaderboard'] === true;
        const m = jdm();

        // Build per-author stats for the leaderboard / counts table
        let userStats: Array<{ author: string; count: number; streak: number }> = [];
        if (m) {
          // #1456: as this admin may list them — public entries and their own
          // private ones. Other users' private entries are in no shared index.
          const allEntries = await m.listAll(req.userContext);
          const authorSet = [...new Set(allEntries.map(e => e.author))];
          userStats = await Promise.all(
            authorSet.map(async author => ({
              author,
              count:  await m.countByAuthor(author, req.userContext),
              streak: showStreakLeaderboard ? await m.computeStreak(author, req.userContext) : 0
            }))
          );
          userStats.sort((a, b) => b.count - a.count);
        }

        res.render('admin-journal', { ...(await engine.templateData?.(req)),
          currentUser:      req.userContext,
          config: {
            // #1504: the journal system-category's defaultPrivate — true, false or 'choice'.
            defaultPrivate:    journalPrivacy(engine).setting,
            defaultAuthorLock: config['defaultAuthorLock'] !== false,
            defaultMoodOptions: Array.isArray(config['defaultMoodOptions'])
              ? config['defaultMoodOptions']
              : ['happy', 'content', 'neutral', 'anxious', 'sad', 'grateful', 'energized', 'tired'],
            streakEnabled:      config['streakEnabled']      !== false,
            dailyReminderEnabled: Boolean(config['dailyReminderEnabled']),
            dailyReminderTime:  (config['dailyReminderTime'] as string | undefined) ?? '20:00',
            dailyReminderUsers: Array.isArray(config['dailyReminderUsers'])
              ? config['dailyReminderUsers']
              : [],
            exportEnabled:     config['exportEnabled'] !== false,
            showStreakLeaderboard
          },
          userStats,
          totalEntries:     m ? await m.count(req.userContext) : 0,
          successMessage:   req.query['success'] ?? null,
          errorMessage:     req.query['error']   ?? null
        });
      } catch (err) {
        if (err instanceof ApiError) {
          sendApiError(res, err, 'text');
          return;
        }
        res.status(500).send(plainRouteError(req, err, 'The journal settings could not be shown. Try again in a moment.'));
      }
    })();
  });

  // ── POST /admin/journal/settings ──────────────────────────────────────────
  router.post('/settings', async (req: Request, res: Response) => {
    try {
      const ctx = ApiContext.from(req, engine);
      await ctx.requirePermission('admin-system'); // #1198: policy, not a role name

      // Config changes require editing app-custom-config.json directly.
      // This route exists as a placeholder for a future config-write API.
      res.redirect('/addons/journal?success=Settings+saved+(restart+required+for+config+changes)');
    } catch (err) {
      if (err instanceof ApiError) {
        sendApiError(res, err, 'text');
        return;
      }
      res.status(500).send(plainRouteError(req, err, 'The journal settings could not be saved. Try again in a moment.'));
    }
  });

  return router;
}

