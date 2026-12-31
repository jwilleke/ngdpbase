import BaseManager from './BaseManager.js';
import logger from '../utils/logger.js';
import { promises as fs } from 'fs';
import path from 'path';
import type { WikiEngine } from '../types/WikiEngine.js';
import type ConfigurationManager from './ConfigurationManager.js';
import { scheduleContext, systemContext } from '../context/bootActions.js';
import type IdentityManager from './IdentityManager.js';
import type RoleManager from './RoleManager.js';
import { IDENTITY_ID_PREFIX } from '../utils/username.js';
import type { ActorContext } from '../context/ActorContext.js';
import type EmailManager from './EmailManager.js';
import type UserManager from './UserManager.js';
import type PolicyDecisionPoint from '../security/PolicyDecisionPoint.js';
import type { PluginFormatters } from './PluginManager.js';
import { emailDomain, errorForLog } from '../utils/emailForLog.js';
import { subjectMayDo } from '../utils/subjectMayDo.js';

/**
 * Notification object structure
 */
export interface Notification {
  id: string;
  type: 'maintenance' | 'system' | 'user';
  title: string;
  message: string;
  level: 'info' | 'warning' | 'error' | 'success';
  /** Who it is for, by identity `@id` (#2041); empty means every user. A name with no account is kept as given. */
  targetUsers: string[];
  createdAt: Date;
  expiresAt: Date | null;
  /** Who dismissed it, by identity `@id` (#2041); a name with no account as given. */
  dismissedBy: string[];
  /**
   * When what it reported was over (#1997): set by `resolveByTitles`, never by a
   * person. A resolved notification is kept — history keeps it — but is no
   * longer active. Absent on one never resolved.
   */
  resolvedAt?: Date | null;
  /** What resolved it (#1997), e.g. the backup that succeeded. */
  resolvedBy?: string;
}

/**
 * Input for creating a notification
 */
export interface NotificationInput {
  type?: 'maintenance' | 'system' | 'user';
  title?: string;
  message?: string;
  level?: 'info' | 'warning' | 'error' | 'success';
  /** Usernames or identity `@id`s; stored as `@id`s (#2041). Empty or absent: every user. */
  targetUsers?: string[];
  expiresAt?: Date | null;
  /**
   * False: never email this notification, whatever the escalation settings
   * (#1916). A notice that email is failing must not itself be emailed — the
   * send would fail and report another failure. Not stored.
   */
  escalate?: boolean;
}

/** A notice for administrators: the type and the audience are not the caller's to choose. */
export type AdminNoticeInput = Omit<NotificationInput, 'type' | 'targetUsers'>;

/**
 * Notification statistics
 */
export interface NotificationStats {
  total: number;
  active: number;
  expired: number;
  /** #3059: resolved notices (#1997), so `active + expired + resolved === total`. */
  resolved: number;
  byType: Record<string, number>;
  byLevel: Record<string, number>;
}

/** What a stored notice is now (#3059): resolved wins over expired, expired over active. */
export type NotificationState = 'active' | 'expired' | 'resolved';

/** Which notices a list shows (#3059). */
export type NotificationFilter = NotificationState | 'all';

/** Most notices one page may carry (#3059). */
export const NOTIFICATIONS_MAX_PAGE_SIZE = 100;
/** Notices per page when the caller does not say (#3059). */
export const NOTIFICATIONS_DEFAULT_PAGE_SIZE = 25;

export interface NotificationQuery {
  /** `mine`: addressed to the caller and not dismissed by them. `all`: every stored notice; refused to a caller without admin access. */
  scope: 'mine' | 'all';
  status: NotificationFilter;
  page: number;
  pageSize: number;
}

/** A notice as a list shows it (#3059). */
export interface NotificationRow extends Notification {
  state: NotificationState;
  /** Active, addressed to the caller and not yet dismissed by them: the one case a Dismiss control may show. */
  dismissable: boolean;
}

export interface NotificationPage {
  items: NotificationRow[];
  /** The scope that was applied: `mine` when `all` was asked for and refused. */
  scope: 'mine' | 'all';
  status: NotificationFilter;
  /** Clamped to 1..totalPages. */
  page: number;
  pageSize: number;
  totalPages: number;
  /** Notices matching the status filter, over the whole set. */
  total: number;
  /** Notices per filter in this scope, so the counts a filter box shows are its filter's total. */
  counts: Record<NotificationFilter, number>;
}

/**
 * Maintenance configuration
 */
export interface MaintenanceConfig {
  [key: string]: unknown;
}

/**
 * Stored notifications data structure
 */
interface NotificationsData {
  lastSaved: string;
  notifications: Record<string, Notification>;
}

/**
 * NotificationManager - Handles system notifications and user alerts
 *
 * Manages user-facing notifications and system alerts with persistent storage.
 * Extends BaseManager following the modular manager pattern.
 *
 * @class NotificationManager
 * @extends BaseManager
 *
 * @property {Map<string, Notification>} notifications - Active notifications by ID
 * @property {number} notificationId - Auto-incrementing notification ID
 * @property {string|null} storagePath - Path to notifications storage file
 *
 * @see {@link BaseManager} for base functionality
 *
 * @example
 * const notificationManager = engine.getManager('NotificationManager');
 * notificationManager.addNotification({ title: 'Welcome!', level: 'info' });
 */
class NotificationManager extends BaseManager {
  protected notifications: Map<string, Notification>;
  protected notificationId: number;
  private storagePath: string | null;
  private saveInterval: NodeJS.Timeout | null;
  private logger: typeof logger;

  /**
   * Creates a new NotificationManager instance
   *
   * @constructor
   * @param {any} engine - The wiki engine instance
   */

  constructor(engine: WikiEngine) {
    super(engine);
    this.notifications = new Map();
    this.notificationId = 0;
    this.storagePath = null;
    this.saveInterval = null;
    this.logger = logger.child({ component: 'NotificationManager' });
  }

  /**
   * Initialize the notification manager
   *
   * @async
   * @param {Record<string, unknown>} [config={}] - Configuration object
   * @returns {Promise<void>}
   */
  async initialize(config: Record<string, unknown> = {}): Promise<void> {
    await super.initialize(config);
    this.logger = logger.child({ component: 'NotificationManager' });

    // Pull settings from ConfigurationManager (with safe fallbacks)
    const cfgMgr = this.engine?.getManager<ConfigurationManager>('ConfigurationManager');

    // Use getResolvedDataPath to support INSTANCE_DATA_FOLDER
    const dataDirAbs = cfgMgr?.getResolvedDataPath?.(
      'ngdpbase.notifications.dir',
      './data/notifications'
    ) ?? path.resolve(process.cwd(), process.env.FAST_STORAGE || process.env.INSTANCE_DATA_FOLDER || './data', 'notifications');
    const fileNameCfg = (cfgMgr?.getProperty?.('ngdpbase.notifications.file', 'notifications.json') as string | null) ?? 'notifications.json';
    const intervalCfg = Number(cfgMgr?.getProperty?.('ngdpbase.notifications.auto-save-interval') ?? 5 * 60 * 1000);

    // Build storage path from resolved directory
    this.storagePath = path.join(dataDirAbs, String(fileNameCfg));
    const intervalMs = Number.isFinite(Number(intervalCfg)) ? Number(intervalCfg) : 5 * 60 * 1000;

    // Ensure data directory exists
    const dataDirPath = path.dirname(this.storagePath);
    const preflight = this.preflightConfiguredPath(
      'ngdpbase.notifications.dir',
      dataDirPath
    );
    if (preflight.ok) {
      try {
        await fs.mkdir(dataDirPath, { recursive: true });
      } catch (error) {
        this.logger.warn('Failed to create data directory:', (error as Error).message);
      }
    }
    // If preflight failed, the warning was already logged. loadNotifications()
    // below will gracefully no-op since the file doesn't exist.

    // Load existing notifications
    await this.loadNotifications();
    await this.convertRecipientsToIdentityIds();

    // Set up periodic save
    if (this.saveInterval) clearInterval(this.saveInterval);
    this.saveInterval = setInterval(
      () => {
        void this.saveNotifications();
      },
      Math.max(1000, intervalMs)
    );

    this.logger.info(`NotificationManager initialized with persistence: path=${this.storagePath}, intervalMs=${Math.max(1000, intervalMs)}`);
    this.validateEscalationConfig();
  }

  /**
   * Load notifications from storage
   */
  private async loadNotifications(): Promise<void> {
    if (!this.storagePath) return;

    try {
      const data = await fs.readFile(this.storagePath, 'utf8');
      const notificationsData = JSON.parse(data) as NotificationsData;

      // Restore notifications from storage
      for (const [id, notification] of Object.entries(notificationsData.notifications || {})) {
        // Convert date strings back to Date objects
        if (notification.createdAt) {
          notification.createdAt = new Date(notification.createdAt);
        }
        if (notification.expiresAt) {
          notification.expiresAt = new Date(notification.expiresAt);
        }
        if (notification.resolvedAt) {
          notification.resolvedAt = new Date(notification.resolvedAt);
        }

        this.notifications.set(id, notification);

        // Update notification ID counter
        const idNum = parseInt(id.split('_')[1]);
        if (idNum > this.notificationId) {
          this.notificationId = idNum;
        }
      }

      this.logger.info(`Loaded ${this.notifications.size} notifications from storage`);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        this.logger.info('No existing notification storage file found, starting fresh');
      } else {
        this.logger.error('Failed to load notifications from storage:', (error as Error).message);
      }
    }
  }

  /**
   * Once, at start-up (#2041): every stored `targetUsers` and `dismissedBy`
   * entry that is still a username gets `IdentityManager.convertReference`'s
   * answer, under the system context, and the file is written once: that
   * user's identity `@id`, or `orphan:<name>` when the name has no account
   * (it then reaches nobody: a later account with that name is never
   * addressed by it). `@id`s, orphans, `anonymous` and the system principal
   * are left alone, so a second start writes nothing. Orphans are reported,
   * counts only: a log line and the admin dashboard's needs-attention list.
   * When the identity store cannot answer, nothing is changed and the pass is
   * postponed to the next start, reported the same way.
   */
  private async convertRecipientsToIdentityIds(): Promise<void> {
    const identities = this.engine?.getManager<IdentityManager>('IdentityManager');
    if (!identities) return;
    if (!identities.canAnswer()) {
      this.postponeConversion('the identity store is unavailable');
      return;
    }
    const ctx = systemContext(this.engine, 'convert notification recipients from username to identity @id (#2041)');
    const changes: Array<{ list: string[]; at: number; value: string }> = [];
    let converted = 0, orphans = 0;
    try {
      for (const notification of this.notifications.values()) {
        for (const field of ['targetUsers', 'dismissedBy'] as const) {
          const list = Array.isArray(notification[field]) ? notification[field] : [];
          for (let at = 0; at < list.length; at++) {
            if (typeof list[at] !== 'string') continue;
            const { value, outcome } = await identities.convertReference(ctx, list[at]);
            if (outcome === 'orphan' || outcome === 'orphaned') orphans++;
            if (outcome === 'converted') converted++;
            if (value !== list[at]) changes.push({ list, at, value });
          }
        }
      }
    } catch (error) {
      this.postponeConversion(error instanceof Error ? error.message : String(error));
      return;
    }
    for (const { list, at, value } of changes) list[at] = value;
    if (changes.length > 0) {
      await this.saveNotifications();
      this.logger.info(`Converted ${converted} notification recipient(s) from username to identity @id (#2041)`);
    }
    if (orphans > 0) {
      // #2097: an orphan is the intended final state and needs nothing from an administrator, so it is logged at info and never marked needs-attention.
      this.logger.info(`${orphans} notification recipient(s) are orphaned: their username has no account, so the notice reaches nobody by it (#2041)`);
    }
  }

  /** The identity store could not answer: nothing is converted this start, and the next start tries again (#2041). */
  private postponeConversion(why: string): void {
    this.logger.warn(`Notification recipients were not converted to identity @ids: identity store unavailable, conversion postponed to the next start (#2041): ${why}`);
    // #2354: the dashboard says it in plain words; the developer detail is in the line above.
    this.markNeedsAttention('Some notifications still name their recipients the old way, because the contacts were not available when the site started. Restart the site to try again.');
  }

  /**
   * Save notifications to storage
   */
  private async saveNotifications(): Promise<void> {
    if (!this.storagePath) return;

    try {
      const notificationsData: NotificationsData = {
        lastSaved: new Date().toISOString(),
        notifications: Object.fromEntries(this.notifications)
      };

      await fs.writeFile(this.storagePath, JSON.stringify(notificationsData, null, 2));
      this.logger.debug(`Saved ${this.notifications.size} notifications to storage`);
    } catch (error) {
      this.logger.error('Failed to save notifications to storage:', (error as Error).message);
    }
  }

  /**
   * Create a new notification
   * @param {NotificationInput} notification - Notification object
   * @param {string} notification.type - Type of notification (maintenance, system, user)
   * @param {string} notification.title - Notification title
   * @param {string} notification.message - Notification message
   * @param {string} notification.level - Severity level (info, warning, error, success)
   * @param {Array} notification.targetUsers - Array of usernames to notify (empty for all)
   * @param {Date} notification.expiresAt - When notification expires
   * @returns {Promise<string>} Notification ID
   */
  async createNotification(notification: NotificationInput): Promise<string> {
    // #2041: recipients by identity @id; a name with no account as given.
    const identities = this.engine?.getManager<IdentityManager>('IdentityManager');
    const targetUsers: string[] = [];
    for (const name of notification.targetUsers || []) {
      targetUsers.push(identities && !name.startsWith(IDENTITY_ID_PREFIX)
        ? (await identities.identityIdOf(systemContext(this.engine, 'address a notification: the recipient identity @id (#2041)'), name)) ?? name
        : name);
    }
    const id = `notification_${++this.notificationId}`;
    const fullNotification: Notification = {
      id,
      type: notification.type || 'system',
      title: notification.title || 'System Notification',
      message: notification.message || '',
      level: notification.level || 'info',
      targetUsers,
      createdAt: new Date(),
      expiresAt: notification.expiresAt || null,
      dismissedBy: []
    };

    this.notifications.set(id, fullNotification);

    this.logger.info(`Created notification: ${id}`, {
      type: fullNotification.type,
      level: fullNotification.level,
      title: fullNotification.title
    });

    // Save to storage
    await this.saveNotifications();

    if (notification.escalate !== false) this.escalateByEmail(fullNotification);  // fire-and-forget
    return id;
  }

  /**
   * Replace an active notification's message in place (#1916) — a running
   * count on one notice instead of a new notice per event. Never escalates:
   * the notification was already escalated, or not, when it was created.
   * @returns false when there is no such notification
   */
  async updateNotificationMessage(notificationId: string, message: string): Promise<boolean> {
    const notification = this.notifications.get(notificationId);
    if (!notification) return false;
    notification.message = message;
    await this.saveNotifications();
    return true;
  }

  /**
   * The one way to tell administrators something (#2040): a `system`
   * notification targeted at the users holding `admin-system`. A notification
   * with no targetUsers reaches every user, so no admin notice is created any
   * other way. Nobody holds admin-system: the log line stands alone and null is
   * returned.
   *
   * @returns the notification id, or null when there was nobody to tell
   */
  async notifyAdmins(input: AdminNoticeInput): Promise<string | null> {
    const pdp = this.engine.getManager<PolicyDecisionPoint>('PolicyDecisionPoint');
    const admins = (await pdp?.usersHolding('admin-system')) ?? [];
    if (admins.length === 0) {
      this.logger.error(`No user holds admin-system; '${input.title ?? 'System Notification'}' is in the log only (#2040)`);
      return null;
    }
    return this.createNotification({ ...input, type: 'system', targetUsers: admins });
  }

  /**
   * Tell the holders of the role `roleName` (#1969), a role the site names in
   * its configuration, such as who posts a letter. The holders are found
   * through RoleManager, from the role records: a role name is not a
   * permission, so `usersHolding` cannot answer it. A notification with no
   * targetUsers reaches every user, so with no holder (or no role named) the
   * administrators are told instead ({@link notifyAdmins}), and with none of
   * them nothing is created: the log line stands alone.
   *
   * @returns the notification id, or null when there was nobody to tell
   */
  async notifyRoleHolders(roleName: string, input: AdminNoticeInput): Promise<string | null> {
    const name = typeof roleName === 'string' ? roleName.trim() : '';
    const roles = this.engine.getManager<RoleManager>('RoleManager');
    const holders = name && roles
      ? await roles.holdersOf(systemContext(this.engine, `tell the holders of the role '${name}' (#1969)`), name)
      : [];
    if (holders.length === 0) {
      this.logger.warn(`Nobody holds the role '${name}'; '${input.title ?? 'System Notification'}' goes to the administrators (#1969)`);
      return this.notifyAdmins(input);
    }
    return this.createNotification({ ...input, type: 'system', targetUsers: holders });
  }

  /**
   * Add a notification (alias for createNotification for backward compatibility)
   * @param {NotificationInput} notification - Notification object
   * @returns {Promise<string>} Notification ID
   */
  async addNotification(notification: NotificationInput): Promise<string> {
    return this.createNotification(notification);
  }

  /**
   * The notifications for the caller: addressed to every user, or to them by
   * identity `@id` (#2041), or by username on one with no account; never one
   * they dismissed.
   * @param ctx - Who is asking: the request's subject, forwarded
   * @param {boolean} includeExpired - Include expired notifications
   * @returns Array of notifications
   */
  async getUserNotifications(ctx: ActorContext, includeExpired: boolean = false): Promise<Notification[]> {
    const username = ctx.username;
    const id = await this.engine?.getManager<IdentityManager>('IdentityManager')
      ?.identityIdOf(systemContext(this.engine, 'list notifications for a user: their identity @id (#2041)'), username);
    const me = (who: string): boolean => who === username || (Boolean(id) && who === id);
    const now = new Date();
    const userNotifications: Notification[] = [];

    for (const notification of this.notifications.values()) {
      // Check if notification is expired (or resolved, #1997)
      if (!includeExpired && ((notification.expiresAt && notification.expiresAt < now) || notification.resolvedAt)) {
        continue;
      }

      // Check if notification is for this user or all users
      if (notification.targetUsers.length === 0 || notification.targetUsers.some(me)) {
        // Check if user has dismissed this notification
        if (!notification.dismissedBy.some(me)) {
          userNotifications.push(notification);
        }
      }
    }

    return userNotifications;
  }

  /**
   * Dismiss a notification for the caller.
   *
   * #1235: takes the caller's context, not a name, for a uniform door — the
   * dismisser is `ctx.username`. Hides the banner from that one person and
   * changes nothing else; recorded in the log line, not the audit trail.
   * @param {string} notificationId - Notification ID
   * @param ctx - Who is dismissing: the request's subject, forwarded
   * @returns {Promise<boolean>} Success status
   */
  async dismissNotification(notificationId: string, ctx: ActorContext): Promise<boolean> {
    const notification = this.notifications.get(notificationId);
    if (!notification) {
      return false;
    }

    const username = ctx.username;
    // #2041: the dismisser by identity @id; a name with no account as given.
    const dismisser = (await this.engine?.getManager<IdentityManager>('IdentityManager')
      ?.identityIdOf(systemContext(this.engine, 'record a notification dismissal: the user identity @id (#2041)'), username)) ?? username;
    if (!notification.dismissedBy.includes(dismisser)) {
      notification.dismissedBy.push(dismisser);
      this.logger.info(`Notification ${notificationId} dismissed by ${username}`);

      // Save to storage
      await this.saveNotifications();
    }

    return true;
  }

  /**
   * Dismiss each of `notificationIds` for the caller (#3059): the same personal
   * dismissal as {@link dismissNotification}, with the dismisser looked up once
   * and the file written once, and only when a notice changed. An unknown id is
   * skipped. It does not check that a notice is addressed to the caller: a
   * route that takes the ids from a person must (`getUserNotifications`).
   * @returns how many of the ids named a stored notice
   */
  async dismissNotifications(notificationIds: readonly string[], ctx: ActorContext): Promise<number> {
    const username = ctx.username;
    const dismisser = (await this.engine?.getManager<IdentityManager>('IdentityManager')
      ?.identityIdOf(systemContext(this.engine, 'record notification dismissals: the user identity @id (#2041)'), username)) ?? username;
    let known = 0;
    let changed = 0;
    for (const id of new Set(notificationIds)) {
      const notification = this.notifications.get(id);
      if (!notification) continue;
      known++;
      if (!notification.dismissedBy.includes(dismisser)) {
        notification.dismissedBy.push(dismisser);
        changed++;
      }
    }
    if (changed > 0) {
      this.logger.info(`${changed} notification(s) dismissed by ${username}`);
      await this.saveNotifications();
    }
    return known;
  }

  /**
   * Create maintenance mode notification
   * @param {boolean} enabled - Whether maintenance mode is enabled
   * @param {string} adminUsername - Admin who toggled maintenance mode
   * @param {MaintenanceConfig} config - Maintenance configuration
   * @returns {Promise<string>} Notification ID
   */
  async createMaintenanceNotification(enabled: boolean, adminUsername: string, _config: MaintenanceConfig = {}): Promise<string> {
    const title = enabled ? 'Maintenance Mode Enabled' : 'Maintenance Mode Disabled';
    const message = enabled ? `The system is now in maintenance mode. Regular users will see a maintenance page until it is disabled by ${adminUsername}.` : `Maintenance mode has been disabled by ${adminUsername}. The system is now fully accessible to all users.`;

    const level = enabled ? 'warning' : 'success';

    // Set expiration - maintenance notifications expire when mode changes
    const expiresAt = enabled ? null : new Date(Date.now() + 24 * 60 * 60 * 1000); // 24 hours for disable notifications

    return await this.createNotification({
      type: 'maintenance',
      title,
      message,
      level,
      targetUsers: [], // All users
      expiresAt
    });
  }

  /**
   * Mark every stored notification whose whole title is one of `titles`, and
   * that is not resolved yet, as resolved (#1997). Nothing is deleted: the
   * notification stays stored, with when it was resolved and what resolved it,
   * and " Resolved by <resolvedBy>." added to its message, but it is no longer
   * active (`getAllNotifications(false)`). It matches a title exactly, never a
   * start of one, and refuses an empty list or an empty title or `resolvedBy`.
   * @param {readonly string[]} titles - The whole titles to resolve
   * @param {string} resolvedBy - What resolved them, as an admin reads it
   * @returns {Promise<number>} Number of notifications newly resolved
   */
  async resolveByTitles(titles: readonly string[], resolvedBy: string): Promise<number> {
    if (!Array.isArray(titles) || titles.length === 0 || titles.some((t) => typeof t !== 'string' || t.length === 0)) {
      throw new Error('resolveByTitles needs a non-empty list of non-empty titles');
    }
    if (typeof resolvedBy !== 'string' || resolvedBy.length === 0) {
      throw new Error('resolveByTitles needs what resolved them');
    }
    const wanted = new Set<string>(titles);
    const now = new Date();
    let resolvedCount = 0;

    for (const notification of this.notifications.values()) {
      if (typeof notification.title !== 'string' || !wanted.has(notification.title) || notification.resolvedAt) {
        continue;
      }
      notification.resolvedAt = now;
      notification.resolvedBy = resolvedBy;
      notification.message = `${notification.message ? `${notification.message} ` : ''}Resolved by ${resolvedBy}.`;
      resolvedCount++;
    }

    if (resolvedCount > 0) {
      this.logger.info(`Resolved ${resolvedCount} notifications with one of ${wanted.size} fixed titles (resolved by ${resolvedBy})`);
      await this.saveNotifications();
    }

    return resolvedCount;
  }

  /**
   * Get all active notifications
   * @param {boolean} includeExpired - Include expired notifications
   * @returns {Notification[]} Array of all notifications
   */
  getAllNotifications(includeExpired: boolean = false): Notification[] {
    const now = new Date();
    const allNotifications: Notification[] = [];

    for (const notification of this.notifications.values()) {
      if (!includeExpired && ((notification.expiresAt && notification.expiresAt < now) || notification.resolvedAt)) {
        continue;
      }
      allNotifications.push(notification);
    }

    return allNotifications;
  }

  /**
   * Clean up expired notifications
   */
  async cleanupExpiredNotifications(): Promise<void> {
    const now = new Date();
    let cleanedCount = 0;

    for (const [id, notification] of this.notifications.entries()) {
      if (notification.expiresAt && notification.expiresAt < now) {
        this.notifications.delete(id);
        cleanedCount++;
      }
    }

    if (cleanedCount > 0) {
      this.logger.info(`Cleaned up ${cleanedCount} expired notifications`);

      // Save to storage after cleanup
      await this.saveNotifications();
    }
  }

  /**
   * Clear all active (non-expired) notifications
   * @returns {Promise<number>} Number of cleared notifications
   */
  async clearAllActive(): Promise<number> {
    const now = new Date();
    let clearedCount = 0;

    for (const [id, notification] of this.notifications.entries()) {
      // Only delete active notifications (not expired ones, and not resolved ones, which are kept as history, #1997)
      if ((!notification.expiresAt || notification.expiresAt >= now) && !notification.resolvedAt) {
        this.notifications.delete(id);
        clearedCount++;
      }
    }

    if (clearedCount > 0) {
      this.logger.info(`Cleared ${clearedCount} active notifications`);

      // Save to storage after clearing
      await this.saveNotifications();
    }

    return clearedCount;
  }

  /**
   * Delete every stored notification, expired or not, whose whole title is one of `titles` (#2468).
   * A narrow tool for one job: the parser removes the old "MarkupParser Performance Alert: ..."
   * notifications once their numbers are kept elsewhere, naming the three titles it used to write.
   * It matches a title exactly, never a start of one, so another notification cannot be caught, and
   * it refuses an empty list or an empty title, so it can never clear everything. It is not
   * reachable from any route or screen.
   * @param {readonly string[]} titles - The whole titles to delete; the list and each title must not be empty
   * @returns {Promise<number>} Number of deleted notifications
   */
  async removeByTitles(titles: readonly string[]): Promise<number> {
    if (!Array.isArray(titles) || titles.length === 0 || titles.some((t) => typeof t !== 'string' || t.length === 0)) {
      throw new Error('removeByTitles needs a non-empty list of non-empty titles');
    }
    const wanted = new Set<string>(titles);
    let removedCount = 0;

    for (const [id, notification] of this.notifications.entries()) {
      if (typeof notification.title === 'string' && wanted.has(notification.title)) {
        this.notifications.delete(id);
        removedCount++;
      }
    }

    if (removedCount > 0) {
      this.logger.info(`Removed ${removedCount} notifications with one of ${wanted.size} fixed titles`);
      await this.saveNotifications();
    }

    return removedCount;
  }

  /**
   * Take a deleted account out of every notification (#3140, slice 4 of #2007).
   * A notification only they were sent is deleted; one shared with others
   * loses them as a recipient; one for every user is not theirs and stays,
   * minus their dismissal. Recipients are matched by identity `@id` and, for
   * a name kept as given, by username.
   * @param {string} username - The account's username
   * @param {string | null} identityId - Their identity `@id`, read before the Person record goes; null when none
   * @returns {Promise<{ removed: number; trimmed: number }>} Notifications deleted, and notifications changed
   */
  async removeAccount(username: string, identityId: string | null): Promise<{ removed: number; trimmed: number }> {
    if (typeof username !== 'string' || username.trim() === '') {
      throw new Error('NotificationManager.removeAccount needs the username of the deleted account');
    }
    const mine = (who: string): boolean => who === identityId || who.toLowerCase() === username.toLowerCase();
    let removed = 0;
    let trimmed = 0;
    for (const [id, notification] of this.notifications.entries()) {
      const targets = notification.targetUsers ?? [];
      const dismissed = notification.dismissedBy ?? [];
      const addressed = targets.some(mine);
      if (addressed && targets.every(mine)) {
        this.notifications.delete(id);
        removed++;
      } else if (addressed || dismissed.some(mine)) {
        notification.targetUsers = targets.filter((w) => !mine(w));
        notification.dismissedBy = dismissed.filter((w) => !mine(w));
        trimmed++;
      }
    }
    if (removed > 0 || trimmed > 0) await this.saveNotifications();
    this.logger.info(`Removed the account ${username} from notifications: ${removed} deleted, ${trimmed} changed (#3140)`);
    return { removed, trimmed };
  }

  /**
   * Get notification statistics
   * @returns {NotificationStats} Statistics object
   */
  getStats(): NotificationStats {
    const now = new Date();
    let active = 0;
    let expired = 0;
    let resolved = 0;
    const byType: Record<string, number> = {};
    const byLevel: Record<string, number> = {};

    for (const notification of this.notifications.values()) {
      const state = this.stateOf(notification, now);
      if (state === 'resolved') resolved++;
      else if (state === 'expired') expired++;
      else active++;

      byType[notification.type] = (byType[notification.type] || 0) + 1;
      byLevel[notification.level] = (byLevel[notification.level] || 0) + 1;
    }

    return {
      total: this.notifications.size,
      active,
      expired,
      resolved,
      byType,
      byLevel
    };
  }

  /** What `notification` is at `now` (#3059): resolved (#1997) wins over expired, expired over active. */
  private stateOf(notification: Notification, now: Date): NotificationState {
    if (notification.resolvedAt) return 'resolved';
    if (notification.expiresAt && new Date(notification.expiresAt) < now) return 'expired';
    return 'active';
  }

  /**
   * One page of the notices a viewer may see, filtered and sliced here (#3059),
   * so a filter covers the whole set and never only the page that was loaded
   * (#1237). Newest first. `scope: 'all'` lists every stored notice, and is
   * answered as `mine` for a caller who holds neither `admin-read` nor
   * `admin-system`, whatever was asked for.
   * @param ctx - Who is asking: the request's subject, forwarded
   * @param query - Scope, status filter, page and page size
   */
  async queryNotifications(ctx: ActorContext, query: NotificationQuery): Promise<NotificationPage> {
    const pageSize = Number.isFinite(query.pageSize) && query.pageSize >= 1
      ? Math.min(Math.floor(query.pageSize), NOTIFICATIONS_MAX_PAGE_SIZE)
      : NOTIFICATIONS_DEFAULT_PAGE_SIZE;
    const scope = query.scope === 'all'
      && (await subjectMayDo(this.engine, ctx, 'admin-read') || await subjectMayDo(this.engine, ctx, 'admin-system'))
      ? 'all'
      : 'mine';
    const me = await this.matcherFor(ctx);
    const now = new Date();

    const rows: NotificationRow[] = [];
    for (const notification of this.notifications.values()) {
      const addressed = notification.targetUsers.length === 0 || notification.targetUsers.some(me);
      const dismissed = notification.dismissedBy.some(me);
      if (scope === 'mine' && (!addressed || dismissed)) continue;
      const state = this.stateOf(notification, now);
      rows.push({ ...notification, state, dismissable: state === 'active' && addressed && !dismissed });
    }
    rows.sort((a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime());

    const counts: Record<NotificationFilter, number> = { all: rows.length, active: 0, expired: 0, resolved: 0 };
    for (const row of rows) counts[row.state]++;

    const matching = query.status === 'all' ? rows : rows.filter((row) => row.state === query.status);
    const totalPages = Math.max(1, Math.ceil(matching.length / pageSize));
    const requested = Number.isFinite(query.page) ? Math.floor(query.page) : 1;
    const page = Math.min(Math.max(1, requested), totalPages);

    return {
      items: matching.slice((page - 1) * pageSize, page * pageSize),
      scope,
      status: query.status,
      page,
      pageSize,
      totalPages,
      total: matching.length,
      counts
    };
  }

  /** Does a stored recipient name `ctx`: by username, or by identity `@id` (#2041)? Looked up once. */
  private async matcherFor(ctx: ActorContext): Promise<(who: string) => boolean> {
    const username = ctx.username;
    const id = await this.engine?.getManager<IdentityManager>('IdentityManager')
      ?.identityIdOf(systemContext(this.engine, 'list notifications: the viewer identity @id (#3059)'), username);
    return (who: string): boolean => who === username || (Boolean(id) && who === id);
  }

  private validateEscalationConfig(): void {
    const configManager = this.engine?.getManager<ConfigurationManager>('ConfigurationManager');
    if (!configManager) return;
    if (!configManager.getProperty('ngdpbase.notifications.escalation.enabled', false)) return;

    const emailManager = this.engine?.getManager<EmailManager>('EmailManager');
    if (!emailManager?.isEnabled()) {
      this.logger.warn('[NotificationManager] escalation.enabled=true but ngdpbase.mail.enabled=false — escalation emails will not send');
      return;
    }
    if (emailManager.getProviderName() === 'console') {
      this.logger.warn('[NotificationManager] escalation.enabled=true but mail provider is "console" — emails will print to log, not be delivered');
    }
    if (!emailManager.getFrom()) {
      this.logger.warn('[NotificationManager] escalation.enabled=true but no from address configured — escalation emails will not send');
      return;
    }
    this.logger.info('[NotificationManager] Email escalation active — levels: %s, to: holders of admin-system',
      configManager.getProperty('ngdpbase.notifications.escalation.levels', ['error'])
    );
  }

  private escalateByEmail(notification: Notification): void {
    this._doEscalateByEmail(notification).catch(err => {
      this.logger.warn(`[NotificationManager] Email escalation failed: ${errorForLog(err)}`);
    });
  }

  private async _doEscalateByEmail(notification: Notification): Promise<void> {
    const configManager = this.engine?.getManager<ConfigurationManager>('ConfigurationManager');
    if (!configManager) return;

    const enabled = configManager.getProperty('ngdpbase.notifications.escalation.enabled', false) as boolean;
    if (!enabled) return;

    const levels = configManager.getProperty('ngdpbase.notifications.escalation.levels', ['error']) as string[];
    if (!levels.includes(notification.level)) return;

    const emailManager = this.engine?.getManager<EmailManager>('EmailManager');
    if (!emailManager?.isEnabled()) {
      this.logger.debug('[NotificationManager] Email escalation skipped: mail not enabled');
      return;
    }
    if (!emailManager.getFrom()) {
      this.logger.warn('[NotificationManager] Email escalation skipped: no from address configured');
      return;
    }

    const userManager = this.engine?.getManager<UserManager>('UserManager');
    if (!userManager) return;

    // #2196: the people an admin notice reaches, holders of admin-system asked
    // of the PDP as notifyAdmins does, never a role name.
    const admins = new Set((await this.engine?.getManager<PolicyDecisionPoint>('PolicyDecisionPoint')?.usersHolding('admin-system')) ?? []);
    const withEmail = (await userManager.getUsers())
      .filter(u => admins.has(u.username) && u.isActive !== false && u.email && u.email.includes('@'));

    if (withEmail.length === 0) {
      this.logger.debug('[NotificationManager] No holder of admin-system with an email address; nothing to escalate to');
      return;
    }

    const subject = `[${notification.level.toUpperCase()}] ${notification.title}`;
    const text = `${notification.title}\n\n${notification.message}\n\nLevel: ${notification.level}\nCreated: ${notification.createdAt.toISOString()}`;
    // Titles and messages can carry file names (#2191); escape with PluginManager's
    // formatter (#1820, the one escapeHtml), then keep the line breaks. Its absence
    // is a wiring fault, not a reason to send a value unescaped.
    const formatters = this.engine?.getManager<{ formatters?: PluginFormatters }>('PluginManager')?.formatters;
    if (!formatters) throw new Error('PluginManager is not available to escape the escalation email (#2191)');
    const { escapeHtml } = formatters;
    const html =`<h2>${escapeHtml(notification.title)}</h2><p>${escapeHtml(notification.message).replace(/\n/g, '<br>')}</p><p><strong>Level:</strong> ${notification.level}<br><strong>Created:</strong> ${notification.createdAt.toISOString()}</p>`;

    const sender = scheduleContext(this.engine, `notification escalation: email ${notification.level} notice`);
    for (const user of withEmail) {
      // #1916: a failed send is reported once, by EmailManager; it is not
      // logged again here, and the other recipients are still tried.
      const sent = await emailManager.sendTo(sender, user.email, subject, text, html).then(() => true, () => false);
      if (sent) this.logger.info(`[NotificationManager] Escalation email sent to ${user.username} (an address at ${emailDomain(user.email)})`);
    }
  }

  /**
   * Shutdown the notification manager
   */
  async shutdown(): Promise<void> {
    // Clear the save interval
    if (this.saveInterval) {
      clearInterval(this.saveInterval);
      this.saveInterval = null;
    }

    // Final save
    await this.saveNotifications();

    this.logger.info('NotificationManager shutdown complete');
  }
}

export default NotificationManager;

