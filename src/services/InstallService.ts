import fs from 'fs-extra';
import { systemContext } from '../context/bootActions.js';
import type { ActorContext } from '../context/ActorContext.js';
import path from 'path';
import crypto from 'crypto';
import logger from '../utils/logger.js';
import { chmodSecretFile, ensureSecretDir } from '../utils/secretFileMode.js';
import { ensureBackupFolder } from '../utils/backupFolder.js';
import { filenameFromOrg } from '../utils/orgFilename.js';
import { SEEDED_SHIPPED_PAGES_FILE, SeededShippedPages } from '../utils/seededShippedPages.js';
import type ConfigurationManager from '../managers/ConfigurationManager.js';
import type PageManager from '../managers/PageManager.js';

/**
 * Wiki engine interface
 */
interface WikiEngine {
  getManager(name: string): unknown;
}


/**
 * User manager interface
 */
interface RoleManager {
  hasRole(ctx: ActorContext, username: string, role: string): Promise<boolean>;
}

interface UserManager {
  updateUser(username: string, updates: Record<string, unknown>, ctx: ActorContext): Promise<void>;
  provider?: {
    loadUsers(): Promise<void>;
  };
}

/**
 * Installation data from form
 */
interface InstallData {
  applicationName: string;
  baseURL: string;
  adminUsername: string;
  adminPassword: string;
  adminPasswordConfirm: string;
  adminEmail: string;
  orgName: string;
  orgLegalName?: string;
  orgDescription: string;
  orgFoundingDate?: string;
  /** Canonical URL of the organization (becomes Organization.@id). #617 */
  orgUrl?: string;
  orgAddressLocality?: string;
  orgAddressRegion?: string;
  orgAddressCountry?: string;
  sessionSecret?: string;
  /**
   * The operator's answers to the setup decisions (#1627), keyed by
   * {@link INSTALL_DECISIONS} id. A missing or blank answer is a skip: the
   * step writes nothing and today's default stands.
   */
  decisions?: Record<string, unknown>;
}

interface OrganizationManagerLike {
  /** Seed the anchor org from install-form data. Idempotent on filename. */
  seedFromConfig(data: {
    orgName: string;
    orgLegalName?: string;
    orgDescription?: string;
    orgFoundingDate?: string;
    orgUrl?: string;
    orgAddressLocality?: string;
    orgAddressRegion?: string;
    orgAddressCountry?: string;
    adminEmail?: string;
    filename?: string;
  }): Promise<unknown>;
  delete(ctx: ActorContext, id: string): Promise<boolean>;
  getInstallOrg(): Promise<{ '@id': string } | null>;
}

/**
 * What the setup decisions can read about the site while they are resolved.
 */
interface DecisionContext {
  /** The system-categories as ConfigurationManager serves them: shipped, operator and add-on declared. */
  categories: Record<string, { storageLocation?: { privatestore?: string }; encrypt?: boolean } | undefined>;
}

/** What one answered decision does: config to write, and what to hand off after install. */
interface DecisionOutcome {
  config?: Record<string, unknown>;
  /** The password minimum length chosen, which the first admin password must meet. */
  passwordMinLength?: number;
  handoff?: { enrolPasskey?: boolean };
}

/**
 * One security decision the first admin is stepped through (#1627). The form
 * body, the config write and the later re-run screen all read
 * {@link INSTALL_DECISIONS}, so a decision is added in one place.
 *
 * `resolve` returns null for a skip (blank or missing answer) and throws an
 * Error naming the problem for an answer it refuses. No step offers a weaker
 * value than the shipped default: a skip changes nothing.
 */
export interface InstallDecision {
  id: string;
  /** The question, in the words the form shows. */
  title: string;
  /** The trade-off in one or two sentences, in the words the form shows. */
  summary: string;
  /** The kind of input the form draws; `perCategory` is one on/off choice per private-store category. */
  control: 'number' | 'choice' | 'perCategory';
  /** The shipped default, in the words the form shows beside the skip. */
  defaultLabel: string;
  /** The answers the form offers besides the skip, as `[value, label]`; unused by `number`. */
  choices?: ReadonlyArray<readonly [string, string]>;
  /** What the form pre-selects when the admin names a kind of site. Only a starting point: the server resolves what is posted. */
  suggested: Partial<Record<SiteKindId, string>>;
  /** True for a step that writes no config, only hands off to the first sign-in: the admin screen does not re-run it. */
  firstRunOnly?: boolean;
  /** What is in force now, in the words the admin screen shows beside the step. */
  current?(read: ConfigReader): string;
  resolve(answer: unknown, context: DecisionContext): DecisionOutcome | null;
}

/** The two reads of ConfigurationManager the re-run needs: what is in force, and what the site's own file holds. */
export interface ConfigReader {
  getProperty(key: string, fallback?: unknown): unknown;
  getCustomProperty(key: string): unknown;
}

/** The kinds of site the setup form asks about to pre-select its other steps (#3169). Never sent to the server. */
export const SITE_KINDS = [
  { id: 'notes', label: 'Notes only' },
  { id: 'personal', label: 'Personal data' },
  { id: 'shared', label: 'Shared with other people' }
] as const;
export type SiteKindId = (typeof SITE_KINDS)[number]['id'];

const ON_OFF_CHOICES = [['on', 'On'], ['off', 'Off']] as const;

/** The shortest password any form accepts when the setting is missing (#1632); a decision cannot go below it. */
const PASSWORD_MIN_LENGTH_FLOOR = 6;
const PASSWORD_MIN_LENGTH_CEILING = 128;
/** The shortest first admin password the install form takes, whatever the chosen minimum. */
const ADMIN_PASSWORD_FLOOR = 8;

const SYSTEM_CATEGORY_KEY = 'ngdpbase.system-category';
const PASSWORD_MIN_LENGTH_KEY = 'ngdpbase.user.security.password-min-length';
const REGISTRATION_KEY = 'ngdpbase.application.registration';
/** What is in force when the site has set nothing: the values in app-default-config.json. */
const SHIPPED_DEFAULTS: Record<string, unknown> = { [PASSWORD_MIN_LENGTH_KEY]: 6, [REGISTRATION_KEY]: true };

/** A blank or missing answer: the operator skipped the step. */
function isSkipped(answer: unknown): boolean {
  return answer === undefined || answer === null || (typeof answer === 'string' && answer.trim() === '');
}

/** A stored on/off setting that reads as off: false, or the text "false". */
function isOff(value: unknown): boolean {
  return value === false || (typeof value === 'string' && value.trim().toLowerCase() === 'false');
}

/** An on/off answer, or null for a skip; anything else is refused naming the step. */
function onOff(answer: unknown, step: string): boolean | null {
  if (isSkipped(answer)) return null;
  const value = typeof answer === 'string' ? answer.trim().toLowerCase() : '';
  if (value === 'on' || value === 'true') return true;
  if (value === 'off' || value === 'false') return false;
  throw new Error(`${step}: the answer must be on or off`);
}

/**
 * The decisions, in the order the form shows them. Each writes an existing
 * config key; none adds a setting. Backup encryption (#1561) is not here: it
 * is the NGDPBASE_BACKUP_KEY environment variable, and writing `.env` is a
 * separate decision.
 */
export const INSTALL_DECISIONS: readonly InstallDecision[] = [
  {
    id: 'passwordMinLength',
    title: 'Password minimum length',
    summary: 'The shortest password anyone may choose. The default is 6; NIST suggests 8 or more. The first admin password must meet it too.',
    control: 'number',
    defaultLabel: '6 characters',
    suggested: { notes: '8', personal: '12', shared: '10' },
    current: (read) => String(read.getProperty(PASSWORD_MIN_LENGTH_KEY, SHIPPED_DEFAULTS[PASSWORD_MIN_LENGTH_KEY])),
    resolve(answer) {
      if (isSkipped(answer)) return null;
      const text = String(answer).trim();
      const length = /^\d+$/.test(text) ? Number(text) : NaN;
      if (!(length >= PASSWORD_MIN_LENGTH_FLOOR && length <= PASSWORD_MIN_LENGTH_CEILING)) {
        throw new Error(`Password minimum length must be a whole number from ${PASSWORD_MIN_LENGTH_FLOOR} to ${PASSWORD_MIN_LENGTH_CEILING}`);
      }
      return { config: { [PASSWORD_MIN_LENGTH_KEY]: length }, passwordMinLength: length };
    }
  },
  {
    id: 'selfRegistration',
    title: 'Self-registration',
    summary: 'On lets visitors ask for an account. Off means only an admin adds people.',
    control: 'choice',
    defaultLabel: 'On',
    choices: ON_OFF_CHOICES,
    suggested: { notes: 'off', personal: 'off' },
    current: (read) => (isOff(read.getProperty(REGISTRATION_KEY, SHIPPED_DEFAULTS[REGISTRATION_KEY])) ? 'off' : 'on'),
    resolve(answer) {
      const on = onOff(answer, 'Self-registration');
      return on === null ? null : { config: { [REGISTRATION_KEY]: on } };
    }
  },
  {
    id: 'encrypt',
    title: 'Private store encryption',
    summary: 'Encrypts the private pages of a category on disk. If the password and the recovery words are both lost, the data is lost.',
    control: 'perCategory',
    defaultLabel: 'Each category as shipped',
    choices: ON_OFF_CHOICES,
    suggested: { personal: 'on' },
    current: () => '',
    resolve(answer, context) {
      if (isSkipped(answer)) return null;
      if (typeof answer !== 'object' || Array.isArray(answer)) {
        throw new Error('Private store encryption: the answer must name a category and on or off');
      }
      const chosen: Record<string, { encrypt: boolean }> = {};
      for (const [category, choice] of Object.entries(answer as Record<string, unknown>)) {
        const encrypt = onOff(choice, `Private store encryption for ${category}`);
        if (encrypt === null) continue;
        // Offered only where the category has a private store; the site's own config says which.
        if (!Object.hasOwn(context.categories, category) || !context.categories[category]?.storageLocation?.privatestore) {
          throw new Error(`Private store encryption: ${category} has no private store on this site`);
        }
        chosen[category] = { encrypt };
      }
      return Object.keys(chosen).length === 0 ? null : { config: { [SYSTEM_CATEGORY_KEY]: chosen } };
    }
  },
  {
    id: 'adminSecondFactor',
    title: 'Second factor for the admin',
    summary: 'Passkey enrolment needs a signed-in admin, so "now" sends the admin to enrol after the first sign-in. "Later" leaves it to the profile page.',
    control: 'choice',
    defaultLabel: 'Later',
    choices: [['now', 'Now, after the first sign-in'], ['later', 'Later, from the profile page']],
    suggested: { personal: 'now', shared: 'now' },
    firstRunOnly: true,
    resolve(answer) {
      if (isSkipped(answer)) return null;
      const value = String(answer).trim().toLowerCase();
      if (value !== 'now' && value !== 'later') throw new Error('Second factor for the admin: the answer must be now or later');
      return { handoff: { enrolPasskey: value === 'now' } };
    }
  }
];

/** One decision as the setup form draws it (#3169): the table's words plus what the form needs to build the input. */
export interface InstallDecisionStep {
  id: string;
  title: string;
  summary: string;
  control: InstallDecision['control'];
  defaultLabel: string;
  choices: ReadonlyArray<readonly [string, string]>;
  /** For `perCategory`: the categories of this site that have a private store. Empty otherwise. */
  categories: string[];
  suggested: Partial<Record<SiteKindId, string>>;
}

/**
 * The setup form's view of {@link INSTALL_DECISIONS}, so the form shows what
 * the server resolves and a decision added to the table shows up in both.
 * `categories` is the site's `ngdpbase.system-category` config.
 */
export function describeDecisions(categories: DecisionContext['categories'] | undefined): InstallDecisionStep[] {
  const privateStore = Object.entries(categories ?? {})
    .filter(([, category]) => category?.storageLocation?.privatestore)
    .map(([name]) => name);
  return INSTALL_DECISIONS.map((d) => ({
    id: d.id,
    title: d.title,
    summary: d.summary,
    control: d.control,
    defaultLabel: d.defaultLabel,
    choices: d.choices ?? [],
    categories: d.control === 'perCategory' ? privateStore : [],
    suggested: d.suggested
  }));
}

/** Everything the answered decisions amount to. */
interface ResolvedDecisions {
  config: Record<string, unknown>;
  passwordMinLength?: number;
  handoff: { enrolPasskey: boolean };
}

/** Copy `fragment` over `target`; the system-category entry merges one level down, per category. */
function mergeDecisionConfig(target: Record<string, unknown>, fragment: Record<string, unknown>): void {
  for (const [key, value] of Object.entries(fragment)) {
    if (key !== SYSTEM_CATEGORY_KEY) {
      target[key] = value;
      continue;
    }
    const existing = target[key];
    const merged: Record<string, unknown> = existing && typeof existing === 'object' && !Array.isArray(existing)
      ? { ...(existing as Record<string, unknown>) }
      : {};
    for (const [category, fields] of Object.entries(value as Record<string, Record<string, unknown>>)) {
      const current = merged[category];
      merged[category] = { ...(current && typeof current === 'object' ? current : {}), ...fields };
    }
    target[key] = merged;
  }
}

/**
 * Resolve every answer through its decision's own `resolve`. Refuses an id that
 * is not a decision, so a typo is not a silent skip. On the re-run screen
 * (`rerun`) a first-run-only step is refused too: it writes nothing there.
 */
function resolveAnswers(answers: Record<string, unknown> | undefined, categories: DecisionContext['categories'], rerun: boolean): ResolvedDecisions {
  const resolved: ResolvedDecisions = { config: {}, handoff: { enrolPasskey: false } };
  if (answers === undefined || answers === null) return resolved;
  if (typeof answers !== 'object' || Array.isArray(answers)) throw new Error('The setup decisions must be a set of answers');
  const known = new Set(INSTALL_DECISIONS.map((d) => d.id));
  for (const id of Object.keys(answers)) {
    if (!known.has(id)) throw new Error(`Unknown setup decision: ${id}`);
    if (rerun && INSTALL_DECISIONS.find((d) => d.id === id)?.firstRunOnly) {
      throw new Error(`${id} is answered at the first sign-in, and cannot be changed here`);
    }
  }
  const context: DecisionContext = { categories };
  for (const decision of INSTALL_DECISIONS) {
    const outcome = decision.resolve(answers[decision.id], context);
    if (!outcome) continue;
    if (outcome.config) mergeDecisionConfig(resolved.config, outcome.config);
    if (outcome.passwordMinLength !== undefined) resolved.passwordMinLength = outcome.passwordMinLength;
    if (outcome.handoff?.enrolPasskey !== undefined) resolved.handoff.enrolPasskey = outcome.handoff.enrolPasskey;
  }
  return resolved;
}

/** One write the admin re-run makes: the config key and the value to set. */
export interface RerunChange {
  key: string;
  value: unknown;
}

/** A decision as the admin re-run screen draws it: the form's step plus what is in force now. */
export interface RerunStep extends InstallDecisionStep {
  /** What is in force now, as the screen words it (empty for `perCategory`, which has `categoryCurrent`). */
  current: string;
  /** For `perCategory`: on or off for each category in `categories`. */
  categoryCurrent: Record<string, 'on' | 'off'>;
}

function categoriesOf(read: ConfigReader): DecisionContext['categories'] {
  return (read.getProperty(SYSTEM_CATEGORY_KEY, {}) ?? {}) as DecisionContext['categories'];
}

/** The decisions the admin screen can change, each with what is in force now. */
export function describeRerun(read: ConfigReader): RerunStep[] {
  const categories = categoriesOf(read);
  const rerunnable = new Set(INSTALL_DECISIONS.filter((d) => !d.firstRunOnly).map((d) => d.id));
  return describeDecisions(categories)
    .filter((step) => rerunnable.has(step.id))
    .map((step) => ({
      ...step,
      current: INSTALL_DECISIONS.find((d) => d.id === step.id)?.current?.(read) ?? '',
      categoryCurrent: Object.fromEntries(step.categories.map((name) => [name, categories[name]?.encrypt === true ? 'on' : 'off']))
    }));
}

/**
 * The writes the admin re-run makes for the submitted answers (#3169). Reads
 * only. A blank or missing answer is a skip: the setting stays as it is, it is
 * never reset to its default. An answer is compared once resolved, so "8" for
 * 8 or " off " for off changes nothing and leaves no audit entry. Any answer
 * that does not resolve throws, so the caller writes none of them.
 */
export function planRerun(answers: unknown, read: ConfigReader): RerunChange[] {
  const categories = categoriesOf(read);
  const { config } = resolveAnswers(answers as Record<string, unknown> | undefined, categories, true);
  const changes: RerunChange[] = [];
  for (const [key, value] of Object.entries(config)) {
    if (key !== SYSTEM_CATEGORY_KEY) {
      if (String(read.getProperty(key, SHIPPED_DEFAULTS[key])) !== String(value)) changes.push({ key, value });
      continue;
    }
    // Only the categories whose answer differs from what is in force; the rest of the site's own entry is kept as written.
    const asked = value as Record<string, { encrypt: boolean }>;
    const differing = Object.entries(asked).filter(([name, fields]) => (categories[name]?.encrypt === true) !== fields.encrypt);
    if (differing.length === 0) continue;
    const own = read.getCustomProperty(SYSTEM_CATEGORY_KEY);
    const merged: Record<string, unknown> = own && typeof own === 'object' && !Array.isArray(own) ? { ...(own as Record<string, unknown>) } : {};
    for (const [name, fields] of differing) {
      const ownEntry = merged[name];
      merged[name] = { ...(ownEntry && typeof ownEntry === 'object' ? ownEntry : {}), ...fields };
    }
    changes.push({ key, value: merged });
  }
  return changes;
}

/**
 * Partial installation state: a custom config written without the marker, left
 * by an earlier attempt or put there by the operator (#1410). The bootstrap
 * admin and the placeholder anchor organization (#1027) are not steps: both
 * exist from the first start.
 */
export interface PartialInstallationState {
  isPartial: boolean;
  steps: {
    configWritten?: boolean;
  };
}

/**
 * Installation result
 */
interface InstallationResult {
  success: boolean;
  message?: string;
  error?: string;
  failedStep?: string;
  newlyCompleted?: string[];
  previouslyCompleted?: string[];
  completedSteps?: string[];
  /** What the operator chose to do after install; the success page acts on it. */
  handoff?: { enrolPasskey: boolean };
}

/**
 * Reset result
 */
interface ResetResult {
  success: boolean;
  message?: string;
  error?: string;
  resetSteps?: string[];
}

/**
 * Headless installation result
 */
interface HeadlessInstallResult {
  success: boolean;
  message?: string;
  error?: string;
  steps: {
    markerCreated: boolean;
  };
}

/**
 * InstallService - Handles first-run installation and configuration
 *
 * Manages the initial setup process including:
 * - Writing app-custom-config.json with user-provided settings
 * - Creating users/organizations.json with Schema.org organization data
 * - Creating the initial admin user
 * - Creating .install-complete marker file in INSTANCE_DATA_FOLDER
 *
 * Installation state is tracked via INSTANCE_DATA_FOLDER/.install-complete file,
 * NOT via config property. This ensures each instance (e.g., Docker container)
 * starts fresh and runs through installation on first access.
 *
 * @class InstallService
 */
class InstallService {
  private engine: WikiEngine;
  private configManager: ConfigurationManager;

  /**
   * Creates a new InstallService instance
   *
   * @constructor
   * @param engine - The wiki engine instance
   */
  constructor(engine: WikiEngine) {
    this.engine = engine;
    this.configManager = engine.getManager('ConfigurationManager') as ConfigurationManager;
  }

  /**
   * Check if installation has been completed
   * Checks for .install-complete file in INSTANCE_DATA_FOLDER
   *
   * @returns True if installation is complete
   */
  async isInstallComplete(): Promise<boolean> {
    const installCompleteFile = this.configManager.getInstallCompletePath();
    return fs.pathExists(installCompleteFile);
  }

  /**
   * Check if installation is required: the marker is missing (#1410).
   *
   * The bootstrap admin and the seeded shipped pages exist from the first
   * start, so they say nothing about whether the operator ran setup. A site
   * that predates the marker is given one at start-up by
   * {@link markExistingSiteInstalled}.
   *
   * @returns True if install is needed
   */
  async isInstallRequired(): Promise<boolean> {
    return !(await this.isInstallComplete());
  }

  /**
   * Write the marker for a site that was set up before the marker decided
   * install state (#1410): no marker, the base URL is configured (the start-up
   * check #642 needs it once the marker exists), and the site has its own
   * custom config or a page it did not ship with. A fresh site has neither and
   * gets the wizard. Runs once at start-up; logs what it inferred.
   *
   * @returns True if the marker was written
   */
  async markExistingSiteInstalled(): Promise<boolean> {
    if (await this.isInstallComplete()) return false;
    if (!this.configManager.isBaseUrlExplicit()) return false;
    const customConfigPath = this.configManager.getCustomConfigPath();
    const reason = await fs.pathExists(customConfigPath)
      ? `custom config ${customConfigPath} exists`
      : await this.#firstUnseededPage();
    if (!reason) return false;
    const marker = this.configManager.getInstallCompletePath();
    await fs.writeJson(marker, { completedAt: new Date().toISOString(), version: '1.0.0', inferred: reason }, { spaces: 2 });
    logger.warn(`[InstallService] ${marker} was missing on a site already set up (${reason}); wrote it so the setup wizard does not run (#1410)`);
    return true;
  }

  /** A page this site did not seed from a shipped source, described for the log, or null. */
  async #firstUnseededPage(): Promise<string | null> {
    const pageManager = this.engine.getManager('PageManager') as PageManager | undefined;
    if (!pageManager) return null;
    const record = await SeededShippedPages.load(this.configManager.getInstanceDataFolder());
    const ctx = systemContext(this.engine, 'install: is this an existing site (#1410)');
    for (const title of await pageManager.getAllPages()) {
      const uuid = (await pageManager.getPageMetadata(title, ctx))?.uuid;
      if (typeof uuid === 'string' && !record.hasUuid(uuid)) return `page "${title}" was not seeded`;
    }
    return null;
  }

  /**
   * Detect partial installation state
   *
   * @returns Partial installation status
   */
  async detectPartialInstallation(): Promise<PartialInstallationState> {
    const completed = await this.isInstallComplete();

    if (completed) {
      return { isPartial: false, steps: {} };
    }

    const configWritten = await fs.pathExists(this.configManager.getCustomConfigPath());
    return { isPartial: configWritten, steps: { configWritten } };
  }

  /**
   * Process installation with provided data
   *
   * Supports retrying partial installations. If some steps are already complete,
   * skips them and continues with remaining steps. This allows users to recover
   * from partial installation states without needing to reset.
   *
   * @async
   * @param installData - Installation form data
   * @returns Result with success status, completed steps, and any errors
   */
  async processInstallation(installData: InstallData): Promise<InstallationResult> {
    const installSteps: string[] = [];
    const alreadyCompleted: string[] = [];

    try {
      // Resolve the setup decisions first: a refused answer stops the install
      // before anything is written, and a chosen minimum length is what the
      // first admin password is checked against.
      const decisions = this.#resolveDecisions(installData.decisions);

      // Validate required fields
      this.#validateInstallData(installData, decisions.passwordMinLength);

      // Every step runs every time (#1410): the config write merges into an
      // existing file and the organization seed is idempotent on filename, so
      // a retry, or a config the operator put there first, still gets the
      // answers from this form.
      const partialState = await this.detectPartialInstallation();
      if (partialState.steps.configWritten) {
        alreadyCompleted.push('configWritten');
      }

      // 1. Write app-custom-config.json
      installSteps.push('writeConfig');
      await this.#writeCustomConfig(installData, decisions.config);

      // 2. Seed the install's anchor Organization via OrganizationManager (#617).
      installSteps.push('writeOrganization');
      await this.#seedOrganization(installData);

      // 3. Update admin password (always do this, user may want to change password)
      installSteps.push('updateAdminPassword');
      await this.#updateAdminPassword(installData);

      // Required pages are not copied here: PageManager seeds them at the end of
      // every engine start-up, before the install form is served (#1405, #1406).

      // 4. Mark installation as complete
      installSteps.push('markComplete');
      await this.#markInstallationComplete();

      return {
        success: true,
        message: 'Installation completed successfully',
        newlyCompleted: installSteps,
        previouslyCompleted: alreadyCompleted,
        handoff: decisions.handoff
      };
    } catch (error) {
      // Log which step failed
      const failedStep = installSteps[installSteps.length - 1] || 'validation';
      const err = error as Error;

      // DEBUG: Log the error
      logger.error('Installation failed:', {
        failedStep,
        error: err.message,
        stack: err.stack
      });

      return {
        success: false,
        error: err.message,
        failedStep,
        completedSteps: [...alreadyCompleted, ...installSteps.slice(0, -1)],
        newlyCompleted: installSteps.slice(0, -1),
        previouslyCompleted: alreadyCompleted
      };
    }
  }

  /**
   * Keep a copy of `file` before an install reset removes or rewrites it
   * (#2746): in `install-reset/` under the backup folder
   * (`ngdpbase.backup.directory`), owner-only, named as the file. Removal rule:
   * a reset replaces the copy the previous reset left, so there is only ever
   * the newest copy of each file, and nothing is left beside live data.
   */
  async #keepResetCopy(file: string): Promise<void> {
    const backups = this.configManager.getResolvedDataPath('ngdpbase.backup.directory', './data/backups');
    ensureBackupFolder(backups); // a folder the site can't reach stops the reset before anything is removed
    const dir = path.join(backups, 'install-reset');
    const warning = ensureSecretDir(dir);
    if (warning) logger.warn(warning);
    const copy = path.join(dir, path.basename(file));
    const next = `${copy}.${process.pid}.tmp`;
    await fs.copy(file, next);
    const notOwnerOnly = chmodSecretFile(next);
    if (notOwnerOnly) logger.warn(notOwnerOnly);
    await fs.rename(next, copy);
  }

  /**
   * Reset partial installation to allow retry
   *
   * @async
   * @returns Result with success status
   */
  async resetInstallation(): Promise<ResetResult> {
    try {
      const partialState = await this.detectPartialInstallation();

      if (!partialState.isPartial) {
        return {
          success: false,
          error: 'No partial installation detected. Nothing to reset.'
        };
      }

      const resetSteps: string[] = [];

      // 1. Remove app-custom-config.json
      const customConfigPath = this.configManager.getCustomConfigPath();
      if (await fs.pathExists(customConfigPath)) {
        // Backup before deleting
        await this.#keepResetCopy(customConfigPath);
        await fs.remove(customConfigPath);
        resetSteps.push('Removed custom config (backup created)');
      }

      // 2. Remove the install's anchor Organization (#617). Stored under
      //    ngdpbase.application.organization.storagedir as one file per org.
      const orgManager = this.engine.getManager('OrganizationManager') as OrganizationManagerLike | null;
      if (orgManager) {
        try {
          const installOrg = await orgManager.getInstallOrg();
          if (installOrg && installOrg['@id']) {
            const removed = await orgManager.delete(systemContext(this.engine, 'install reset: remove the install organization'), installOrg['@id']);
            if (removed) {
              resetSteps.push('Removed install organization');
            }
          }
        } catch (err) {
          logger.warn('Failed to remove install organization during reset:', (err as Error).message);
        }
      }
      // Best-effort legacy cleanup: pre-#617 installs wrote data/users/organizations.json.
      const usersDir = this.configManager.getResolvedDataPath('ngdpbase.user.provider.storagedir', './data/users');
      const legacyOrgPath = path.join(usersDir, 'organizations.json');
      if (await fs.pathExists(legacyOrgPath)) {
        await this.#keepResetCopy(legacyOrgPath);
        await fs.remove(legacyOrgPath);
        resetSteps.push('Removed legacy organizations.json (backup created)');
      }

      // 3. Remove admin user
      const userManager = this.engine.getManager('UserManager') as UserManager;
      const adminExists = await (this.engine.getManager('RoleManager') as RoleManager).hasRole(systemContext(this.engine, 'install reset: does the account admin still hold the admin role'), 'admin', 'admin');
      if (adminExists) {
        // Get the users file path
        const usersPath = path.join(usersDir, 'users.json');
        if (await fs.pathExists(usersPath)) {
          await this.#keepResetCopy(usersPath);

          // Read, remove admin, write back
          const usersData = await fs.readJson(usersPath) as Record<string, unknown>;
          if (usersData.admin) {
            delete usersData.admin;
            await fs.writeJson(usersPath, usersData, { spaces: 2 });
            resetSteps.push('Removed admin user (backup created)');
          }
        }
      }

      // 4. Remove copied pages (only if they were copied during this installation)
      const pagesDir = this.configManager.getResolvedDataPath(
        'ngdpbase.page.provider.filesystem.storagedir',
        './data/pages'
      );

      // Only clear if directory exists and has files
      if (await fs.pathExists(pagesDir)) {
        const files = await fs.readdir(pagesDir);
        const mdFiles = files.filter(f => f.endsWith('.md'));

        if (mdFiles.length > 0) {
          // Create a backup directory
          const backupDir = pagesDir + '.backup-' + Date.now();
          await fs.copy(pagesDir, backupDir);

          // Remove only .md files, keep the directory structure
          for (const file of mdFiles) {
            await fs.remove(path.join(pagesDir, file));
          }
          resetSteps.push(`Removed ${mdFiles.length} pages (backup created)`);
        }
      }

      // #1406: the seeded-pages record says which shipped pages this site already
      // had. With the pages gone it would mark every one as removed on purpose,
      // and the next start-up would seed none of them.
      const seededRecordPath = path.join(path.dirname(this.configManager.getInstallCompletePath()), SEEDED_SHIPPED_PAGES_FILE);
      if (await fs.pathExists(seededRecordPath)) {
        await fs.copy(seededRecordPath, seededRecordPath + '.backup-' + Date.now());
        await fs.remove(seededRecordPath);
        resetSteps.push('Removed seeded-pages record (backup created)');
      }

      // 5. Reload UserManager's provider to clear cached user data
      if (userManager?.provider) {
        await userManager.provider.loadUsers();
        resetSteps.push('Reloaded user cache');
      }

      return {
        success: true,
        message: 'Installation reset successfully. You can now start the installation process again.',
        resetSteps
      };
    } catch (error) {
      const err = error as Error;
      return {
        success: false,
        error: `Reset failed: ${err.message}`
      };
    }
  }

  /**
   * Process headless installation for Docker/K8s automated deployments
   *
   * When HEADLESS_INSTALL=true environment variable is set:
   * - Copies required pages to data/pages/ if empty
   * - Seeds the install's anchor Organization from
   *   `ngdpbase.application.organization.*` config (#617) when one is named
   *   — required so the startup invariant in OrganizationManager.initialize()
   *   doesn't fail on next boot
   * - Creates .install-complete marker
   * - Skips wizard entirely
   *
   * Note: WikiEngine creates the `admin` account automatically. A headless
   * install refuses to start unless an admin password has actually been
   * configured — either by exporting NGDPBASE_ADMIN_PASSWORD and pointing
   * `ngdpbase.user.security.defaultpassword` at it, or by setting that key
   * directly in app-custom-config.json.
   *
   * That refusal is enforced in `assertHeadlessBootstrapPassword`
   * (src/utils/headlessAdminPassword.ts), called from
   * `UserManager.createDefaultAdmin()`. Until #1087 this comment claimed the
   * behaviour without the code implementing it: the config key ships as the
   * literal `admin123`, so a headless deploy with nothing configured came up on
   * a credential published in this repository — failing open where this said it
   * failed closed.
   *
   * Interactive installs are deliberately unaffected: a fresh local install
   * comes up on the shipped password so the setup wizard is reachable, with a
   * startup banner warning until it is changed. An unattended deploy has nobody
   * to read that banner, which is why only the headless path refuses.
   *
   * Custom config: the operator must provide
   * `INSTANCE_DATA_FOLDER/config/app-custom-config.json` (e.g., via a Docker
   * volume mount or k8s ConfigMap) before the headless boot, OR rely on env-var
   * overrides such as `NGDPBASE_BASE_URL` (#642). The headless flow no longer
   * seeds a template config — there is no `*.example` file to copy.
   *
   * @async
   * @returns Result with success status and details of steps performed
   */
  async processHeadlessInstallation(): Promise<HeadlessInstallResult> {
    const steps = {
      markerCreated: false
    };

    try {
      logger.info('[InstallService] Starting headless installation...');

      // Required pages are not copied here: PageManager seeds them at the end of
      // engine start-up, before the headless install runs (#1405, #1406).

      // Headless installs do NOT seed the anchor org from config (#617):
      // org metadata lives in the JSON-LD file at <storagedir>/<file>, not
      // in config keys. Operators wanting a pre-seeded anchor org pre-supply
      // the JSON-LD file alongside their custom config; the startup invariant
      // in OrganizationManager.initialize() validates it. Form-driven seeding
      // happens in #seedOrganization(data) on the /install path instead.

      // Mark installation as complete
      await this.markHeadlessInstallationComplete();
      steps.markerCreated = true;
      logger.info('[InstallService] Created .install-complete marker');

      logger.info('[InstallService] Headless installation completed successfully');

      return {
        success: true,
        message: 'Headless installation completed successfully',
        steps
      };
    } catch (error) {
      const err = error as Error;
      logger.error('[InstallService] Headless installation failed:', {
        error: err.message,
        stack: err.stack,
        steps
      });

      return {
        success: false,
        error: err.message,
        steps
      };
    }
  }

  /**
   * Mark headless installation as complete
   * Creates .install-complete file in INSTANCE_DATA_FOLDER with headless flag
   *
   * @async
   */
  async markHeadlessInstallationComplete(): Promise<void> {
    const installCompleteFile = this.configManager.getInstallCompletePath();

    // Ensure directory exists
    await fs.ensureDir(path.dirname(installCompleteFile));

    // Create marker file with timestamp and headless flag
    const markerContent = {
      completedAt: new Date().toISOString(),
      version: '1.0.0',
      headless: true
    };
    await fs.writeJson(installCompleteFile, markerContent, { spaces: 2 });

    logger.info(`[InstallService] Headless installation marked complete: ${installCompleteFile}`);
  }

  /**
   * Validate installation data
   *
   * @private
   * @param data - Installation data
   * @param chosenMinLength - The password minimum length chosen in the setup decisions, if any
   * @throws If validation fails
   */
  #validateInstallData(data: InstallData, chosenMinLength?: number): void {
    const required: (keyof InstallData)[] = [
      'applicationName',
      'baseURL',
      'adminUsername',
      'adminPassword',
      'adminEmail',
      'orgName',
      'orgDescription'
    ];

    for (const field of required) {
      const value = data[field];
      if (!value || (typeof value === 'string' && value.trim() === '')) {
        throw new Error(`Required field missing: ${field}`);
      }
    }

    // Validate password length: 8 at least, and the minimum the operator just
    // chose when it is higher, so the first admin does not start out breaking
    // the policy set in the same form (#1627).
    const requiredLength = Math.max(ADMIN_PASSWORD_FLOOR, chosenMinLength ?? 0);
    if (data.adminPassword.length < requiredLength) {
      throw new Error(`Password must be at least ${requiredLength} characters long`);
    }

    // Validate password confirmation
    if (data.adminPassword !== data.adminPasswordConfirm) {
      throw new Error('Passwords do not match');
    }

    // Validate email format (allow localhost for admin@localhost)
    const emailRegex = /^[^\s@]+@([^\s@.]+\.)+[^\s@]+$|^[^\s@]+@localhost$/;
    if (!emailRegex.test(data.adminEmail)) {
      throw new Error('Invalid email address');
    }

    // Validate URL format
    try {
      new URL(data.baseURL);
    } catch {
      throw new Error('Invalid base URL');
    }
  }

  /**
   * Turn the operator's answers into config to write and a hand-off (#1627).
   * Refuses an answer for a decision that does not exist, so a typo is not a
   * silent skip.
   *
   * @private
   */
  #resolveDecisions(answers: Record<string, unknown> | undefined): ResolvedDecisions {
    const categories = (this.configManager.getProperty('ngdpbase.system-category', {}) ?? {}) as DecisionContext['categories'];
    return resolveAnswers(answers, categories, false);
  }

  /**
   * Write custom configuration file
   *
   * @private
   * @param data - Installation data
   * @param decisionConfig - The config the answered setup decisions write (#1627)
   */
  async #writeCustomConfig(data: InstallData, decisionConfig: Record<string, unknown> = {}): Promise<void> {
    const customConfigPath = this.configManager.getCustomConfigPath();

    await fs.ensureDir(path.dirname(customConfigPath));

    // Read existing custom config or start fresh
    let customConfig: Record<string, unknown> = {};
    if (await fs.pathExists(customConfigPath)) {
      try {
        customConfig = await fs.readJson(customConfigPath) as Record<string, unknown>;
      } catch {
        customConfig = {};
      }
    }

    // Merge installation data using ConfigurationManager's merge strategy.
    // Org name/url/address/etc. are NOT persisted to config — they live in
    // the org JSON-LD file written by OrganizationManager. Config only holds
    // the pointer to that file.
    const installationProperties: Record<string, unknown> = {
      'ngdpbase.application-name': data.applicationName,
      'ngdpbase.application.base-url': data.baseURL,
      'ngdpbase.session.secret': data.sessionSecret || crypto.randomBytes(32).toString('hex'),
      'ngdpbase.application.organization.file': filenameFromOrg({ url: data.orgUrl, name: data.orgName })
    };

    // Merge with existing config
    Object.assign(customConfig, installationProperties);

    // The decisions' keys, only for the steps the operator answered (#1627).
    // The system-category entry merges per category so an existing override,
    // or an entry the operator wrote, is kept.
    mergeDecisionConfig(customConfig, decisionConfig);

    // Write merged config back to file
    await fs.writeJson(customConfigPath, customConfig, { spaces: 2 });

    // Reload ConfigurationManager to pick up new values
    await this.configManager.reload();
  }

  /**
   * Seed the install's anchor Organization via OrganizationManager (#617).
   *
   * Replaces the prior direct write to data/users/organizations.json.
   * OrganizationManager writes the org file under
   * `ngdpbase.application.organization.storagedir`, named by
   * `ngdpbase.application.organization.file`.
   *
   * @private
   */
  async #seedOrganization(data: InstallData): Promise<void> {
    const orgManager = this.engine.getManager('OrganizationManager') as OrganizationManagerLike | null;
    if (!orgManager) {
      throw new Error('OrganizationManager not registered — cannot seed install organization');
    }
    await orgManager.seedFromConfig({
      orgName: data.orgName,
      orgLegalName: data.orgLegalName,
      orgDescription: data.orgDescription,
      orgFoundingDate: data.orgFoundingDate || new Date().getFullYear().toString(),
      orgUrl: data.orgUrl || data.baseURL,
      orgAddressLocality: data.orgAddressLocality,
      orgAddressRegion: data.orgAddressRegion,
      orgAddressCountry: data.orgAddressCountry,
      adminEmail: data.adminEmail,
      filename: filenameFromOrg({ url: data.orgUrl, name: data.orgName })
    });
  }

  /**
   * Update admin user password during installation
   *
   * Updates the password for the default admin account created during system initialization.
   * Username (admin) and email (admin@localhost) are fixed and cannot be changed.
   *
   * @private
   * @param data - Installation data
   */
  async #updateAdminPassword(data: InstallData): Promise<void> {
    const userManager = this.engine.getManager('UserManager') as UserManager;

    // Update existing admin user (created during system initialization)
    // Only update the password - username and email are fixed
    const updates = {
      password: data.adminPassword
      // username: 'admin' - FIXED, cannot change
      // email: 'admin@localhost' - FIXED, cannot change
    };

    await userManager.updateUser('admin', updates, systemContext(this.engine, 'install: set the bootstrap admin password'));
  }

  /**
   * Mark installation as complete
   * Creates .install-complete file in INSTANCE_DATA_FOLDER
   *
   * @private
   */
  async #markInstallationComplete(): Promise<void> {
    const installCompleteFile = this.configManager.getInstallCompletePath();

    // Ensure directory exists
    await fs.ensureDir(path.dirname(installCompleteFile));

    // Create marker file with timestamp
    const markerContent = {
      completedAt: new Date().toISOString(),
      version: '1.0.0'
    };
    await fs.writeJson(installCompleteFile, markerContent, { spaces: 2 });

    logger.info(`[InstallService] Installation marked complete: ${installCompleteFile}`);
  }

  /**
   * Generate a random session secret
   *
   * @returns Random hex string
   */
  generateSessionSecret(): string {
    return crypto.randomBytes(32).toString('hex');
  }
}

export default InstallService;

