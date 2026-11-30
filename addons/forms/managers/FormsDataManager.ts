
import path from 'path';
import { promises as fsp } from 'fs';
import { isDeepStrictEqual } from 'util';
import { v4 as uuidv4 } from 'uuid';
import { z } from 'zod';
import type { ActorContext } from '../../../dist/src/context/ActorContext.js';
import type { AddonHost } from '../../../dist/src/utils/addonHost.js';
import type { AuditEventSink } from '../../../dist/src/utils/auditEvents.js';
import type PolicyDecisionPoint from '../../../dist/src/security/PolicyDecisionPoint.js';
import type IdentityManager from '../../../dist/src/managers/IdentityManager.js';
import type { ManagerStatus } from '../../../dist/src/managers/BaseManager.js';

// ── Zod schemas ───────────────────────────────────────────────────────────────

const BaseFieldSchema = z.object({
  name:          z.string(),
  type:          z.enum(['text', 'email', 'tel', 'textarea', 'date', 'time', 'dropdown', 'checkbox', 'hidden', 'section', 'amount', 'checklist', 'lines']),
  label:         z.string(),
  required:      z.boolean().default(false),
  description:   z.string().optional(),
  placeholder:   z.string().optional(),
  optionsSource: z.string().optional(),
  options:       z.array(z.string()).optional(),
  prefill:       z.string().optional(),
  // checklist, lines: the amount field whose value the sum is shown against (#1904, #1913)
  totalField:    z.string().optional()
});

/**
 * Types a `lines` row cannot hold (#1913): a row is one value per sub-field,
 * so no nested lines, no grouping, nothing hidden, no list of values.
 */
const NOT_IN_A_ROW: ReadonlyArray<string> = ['lines', 'section', 'hidden', 'checklist'];

/** One sub-field of a `lines` row. */
const RowFieldSchema = BaseFieldSchema.refine(f => !NOT_IN_A_ROW.includes(f.type), {
  message: `a lines row cannot hold a field of type ${NOT_IN_A_ROW.join(', ')}`,
  path: ['type']
});

export const FieldSchema = BaseFieldSchema.extend({
  // lines (#1913): the sub-fields of each row, how many rows, and which sub-field is summed
  fields:      z.array(RowFieldSchema).optional(),
  minRows:     z.number().int().min(0).optional(),
  maxRows:     z.number().int().min(1).optional(),
  amountField: z.string().optional()
}).superRefine((field, ctx) => {
  if (field.type !== 'lines') return;
  if (!field.fields?.length) {
    ctx.addIssue({ code: 'custom', path: ['fields'], message: 'a lines field needs its sub-fields' });
  }
  if (field.minRows !== undefined && field.maxRows !== undefined && field.minRows > field.maxRows) {
    ctx.addIssue({ code: 'custom', path: ['minRows'], message: 'minRows cannot be more than maxRows' });
  }
  if (field.amountField !== undefined && !field.fields?.some(f => f.name === field.amountField && f.type === 'amount')) {
    ctx.addIssue({ code: 'custom', path: ['amountField'], message: 'amountField must name an amount sub-field' });
  }
});

export const FormDefinitionSchema = z.object({
  id:              z.string().regex(/^[a-z0-9-]+$/, 'Form id must be lowercase alphanumeric with hyphens'),
  title:           z.string(),
  description:     z.string().optional(),
  handler:         z.string().optional(),
  proxySubmission: z.boolean().default(false),
  notifyRole:      z.string().default('admin'),
  confirmationUrl: z.string().optional(),
  // false: the handler's answer is the record, and no submission file is kept
  store:           z.boolean().default(true),
  // false: no "New form submission" notice and no email of the details (#1954)
  notify:          z.boolean().default(true),
  fields:          z.array(FieldSchema).min(1),
  // A form an add-on provides (#1973): the add-on, and its version that wrote
  // this copy. Set only by registerShippedForm; such a form is read-only here.
  providedBy:      z.object({ addon: z.string(), version: z.string() }).optional(),
  // "Needs review" (#2072): each submission is filed with core's reviews for
  // the holders of decidePermission; the form's handler runs only when one of
  // them approves it. The submission is kept until then, so store must not be false.
  review:          z.object({ decidePermission: z.string().min(1) }).optional(),
  // The permission that submits this form, asked instead of form-submit (#2548);
  // the form is drawn only for those who hold it. A name the site has not declared refuses everyone.
  submitPermission: z.string().refine(name => name.trim() !== '', 'submitPermission must name a permission').optional()
}).refine(form => !(form.review && form.store === false), {
  message: 'a form that needs review keeps its submissions until they are decided, so store cannot be false',
  path: ['store']
});

export type FormField      = z.infer<typeof FieldSchema>;
export type FormDefinition = z.infer<typeof FormDefinitionSchema>;

export const SubmissionSchema = z.object({
  id:          z.string(),
  formId:      z.string(),
  submittedAt: z.string(),
  // Who submitted it: their identity @id (#2041); `anonymous`, or a name with no account, as given
  submittedBy: z.string(),
  // The submitter's name as shown, kept with the submission (#2041): the @id is not for showing
  submitterName: z.string().optional(),
  onBehalfOf:  z.object({
    name:    z.string().optional(),
    email:   z.string().optional(),
    phone:   z.string().optional(),
    address: z.string().optional()
  }).optional(),
  data:          z.record(z.string(), z.unknown()),
  // The providedBy version of the form it was submitted on (#1973); none for a site-built form
  formVersion:   z.string().optional(),
  status:        z.enum(['pending', 'processed', 'rejected']).default('pending'),
  handlerResult: z.unknown().optional(),
  notes:         z.string().optional()
});

/**
 * What `registerShippedForm` did with an add-on's form (#1973):
 *  - `saved`: there was no copy on this site, so it was written.
 *  - `replaced`: the installed add-on is newer than the version that wrote the
 *    copy, the copy names no version (saved before #1973), or the same version
 *    ships a different definition (#2567); it was rewritten.
 *  - `unchanged`: this same version wrote the copy, and the definition is the
 *    same; nothing was written.
 *  - `refused`: the installed add-on is older than the version that wrote the
 *    copy, or another add-on provides the form; the copy is kept.
 */
export type ShippedFormResult = 'saved' | 'replaced' | 'unchanged' | 'refused';

/**
 * A form an add-on provides cannot be saved, renamed or deleted on the site
 * (#1973): its add-on updates it.
 */
export class ProvidedFormError extends Error {
  readonly formId: string;
  constructor(form: { id: string; title?: string; providedBy?: { addon: string; version: string } }) {
    const by = form.providedBy ? `${form.providedBy.addon} ${form.providedBy.version}` : 'an add-on';
    super(`The form "${form.title ?? form.id}" (${form.id}) is provided by ${by}, which updates it, so it cannot be changed here.`);
    this.name = 'ProvidedFormError';
    this.formId = form.id;
  }
}

/** A request subject or a job context: both name who acts. */
function isActorContext(ctx: unknown): ctx is ActorContext {
  return typeof ctx === 'object' && ctx !== null && typeof (ctx as { username?: unknown }).username === 'string';
}

/** Whether two definitions hold the same thing as stored: compared as their JSON, so a key set to undefined is a key left out. */
function sameDefinition(a: FormDefinition, b: FormDefinition): boolean {
  return isDeepStrictEqual(JSON.parse(JSON.stringify(a)), JSON.parse(JSON.stringify(b)));
}

/** Whether a version is x.y.z, the form core's version checks read (`isAtLeast`). */
function isVersion(isAtLeast: AddonHost['isAtLeast'], value: string): boolean {
  try {
    return isAtLeast(value, value);
  } catch {
    return false;
  }
}

export type FormSubmission   = z.infer<typeof SubmissionSchema>;
export type SubmissionStatus = 'pending' | 'processed' | 'rejected';

// ── Validator builder ─────────────────────────────────────────────────────────

/**
 * The currency forms money is shown in: running totals and the submission
 * email. The `amount` field shows "$" and parses two decimals, so forms money
 * is US dollars throughout.
 */
export const FORMS_CURRENCY = 'USD';

/**
 * Parse a typed amount to whole minor units (cents): `1250`, `1,250.5`,
 * `$1,250.50`. Returns null for anything else, including more than two
 * decimals, a sign, or zero.
 */
export function parseAmount(raw: string): number | null {
  const text = raw.trim().replace(/^\$/, '').replace(/,/g, '');
  if (!/^\d+(\.\d{1,2})?$/.test(text)) return null;
  const [whole, frac = ''] = text.split('.');
  const cents = Number(whole) * 100 + Number(frac.padEnd(2, '0'));
  return Number.isSafeInteger(cents) && cents > 0 ? cents : null;
}

/**
 * Build the submission validator. `choices` holds the options each dropdown
 * offered this viewer (resolved again at submit time); a dropdown value not
 * among them is refused. An amount comes out as whole cents. A `lines`
 * sub-field's choices are keyed `<lines>.<sub-field>` (see resolveChoiceOptions).
 */
export function buildSubmissionValidator(
  form: FormDefinition,
  choices: Map<string, string[]> = new Map()
): z.ZodObject<Record<string, z.ZodTypeAny>> {
  return z.object(fieldsShape(form.fields, name => choices.get(name)));
}

/** One rule per field that carries data: the form's fields, or a `lines` row's. */
function fieldsShape(
  fields: FormField[],
  choicesFor: (name: string) => string[] | undefined
): Record<string, z.ZodTypeAny> {
  const shape: Record<string, z.ZodTypeAny> = {};
  for (const field of fields) {
    if (field.type === 'hidden' || field.type === 'section') continue;
    shape[field.name] = fieldRule(field, choicesFor);
  }
  return shape;
}

function fieldRule(field: FormField, choicesFor: (name: string) => string[] | undefined): z.ZodTypeAny {
  if (field.type === 'checklist') return checklistRule(field, choicesFor(field.name) ?? []);
  if (field.type === 'lines') return linesRule(field, choicesFor);
  const allowed = choicesFor(field.name);
  let rule: z.ZodTypeAny;
  if (field.type === 'email') {
    rule = z.string().email(`${field.label} must be a valid email`);
  } else if (field.type === 'tel') {
    rule = z.string().min(7, `${field.label} must be at least 7 characters`);
  } else if (field.type === 'checkbox') {
    rule = z.union([z.literal('on'), z.literal('true'), z.literal('1')]);
  } else if (field.type === 'amount') {
    rule = z.string().transform((value, ctx) => {
      const cents = parseAmount(value);
      if (cents === null) {
        ctx.addIssue({ code: 'custom', message: `${field.label}: enter an amount such as 125.50` });
        return z.NEVER;
      }
      return cents;
    });
  } else if (field.type === 'dropdown' && allowed) {
    rule = z.string().refine(v => allowed.includes(v), `${field.label}: choose one of the listed options`);
  } else {
    rule = field.required
      ? z.string().min(1, `${field.label} is required`)
      : z.string();
  }
  if (!field.required) rule = z.literal('').or(rule.optional());
  return rule;
}

/** A row whose every value is empty: what an untouched "+ Add line" sends. */
function isEmptyRow(row: unknown): boolean {
  return typeof row === 'object' && row !== null && !Array.isArray(row)
    && Object.values(row).every(v => v === '' || v === null || v === undefined);
}

/**
 * A `lines` field submits an array of row objects (#1913). Fully empty rows
 * at the end are dropped; each remaining row gets its sub-fields' rules, the
 * same rules as top-level fields, so an issue's path is `[lines, i, field]`.
 * `required` means at least one row; `minRows`/`maxRows` bound the count.
 */
function linesRule(field: FormField, choicesFor: (name: string) => string[] | undefined): z.ZodTypeAny {
  const row = z.object(fieldsShape(field.fields ?? [], sub => choicesFor(`${field.name}.${sub}`)));
  const minRows = field.minRows ?? 0;
  const { maxRows } = field;
  const dropTrailingEmpty = (value: unknown): unknown => {
    if (!Array.isArray(value)) return value;
    const rows: unknown[] = [...(value as unknown[])];
    while (rows.length > 0 && isEmptyRow(rows[rows.length - 1])) rows.pop();
    return rows;
  };
  return z.preprocess(dropTrailingEmpty, z.array(row, { error: `${field.label}: send the lines as a list` }))
    .optional()
    .transform(rows => rows ?? [])
    .refine(rows => !field.required || rows.length > 0, `${field.label}: add at least one line`)
    .refine(rows => rows.length >= minRows, `${field.label}: add at least ${minRows} lines`)
    .refine(rows => maxRows === undefined || rows.length <= maxRows, `${field.label}: no more than ${maxRows} lines`);
}

/**
 * A checklist submits the ticked values as an array (#1904). Each must be one
 * of the choices it offered this viewer; `required` means at least one.
 * A value ticked twice counts once.
 */
function checklistRule(field: FormField, allowed: string[]): z.ZodTypeAny {
  return z.array(z.string(), { error: `${field.label}: tick from the listed options` })
    .optional()
    .transform(values => [...new Set(values ?? [])])
    .refine(values => values.every(v => allowed.includes(v)), `${field.label}: tick only the listed options`)
    .refine(values => !field.required || values.length > 0, `${field.label}: tick at least one`);
}

/**
 * Flatten validation issues to one message per field, for showing next to it.
 * A `lines` row's sub-field is keyed `lines[<0-based row>].<field>` (#1913),
 * the key a handler returns in `fields` too.
 */
export function fieldErrors(error: z.ZodError): Record<string, string> {
  const out: Record<string, string> = {};
  for (const issue of error.issues) {
    const [first, row, sub] = issue.path;
    const name = typeof row === 'number' && typeof sub === 'string'
      ? `${String(first)}[${row}].${sub}`
      : String(first ?? '');
    if (name && !(name in out)) out[name] = issue.message;
  }
  return out;
}

// ── FormsDataManager ──────────────────────────────────────────────────────────

export default class FormsDataManager {
  private dataPath: string;
  private definitions: Map<string, FormDefinition> = new Map();
  private engine: { getManager: (name: string) => unknown } | null;
  /** The form ids each add-on registered this boot (#1973): what it still provides. */
  private registeredThisBoot: Map<string, Set<string>> = new Map();
  /** What the admin dashboard is told about the start-up conversion (#2041): a postponed pass (orphans are not, #2097); null when nothing. */
  private attention: string | null = null;

  /** What core handed the forms add-on (#1813): `actorOf`, `systemContext`, `isAtLeast`. */
  private readonly host: AddonHost;

  /**
   * @param engine - The running engine
   * @param dataPath - Where definitions and submissions are kept
   * @param host - What core handed the forms add-on (`register`'s third argument)
   */
  constructor(engine: unknown, dataPath: string, host: AddonHost) {
    this.engine = (engine ?? null) as { getManager: (name: string) => unknown } | null;
    this.dataPath = dataPath;
    this.host = host;
  }

  async initialize(): Promise<void> {
    // #1876, #1985: the add-on's dataPath is backed up by BackupManager, and a staged
    // restore of it was put in place before register() ran.
    await fsp.mkdir(path.join(this.dataPath, 'definitions'), { recursive: true });
    await fsp.mkdir(path.join(this.dataPath, 'submissions'), { recursive: true });
    await this.loadDefinitions();
    await this.convertSubmittersToIdentityIds();
  }

  /**
   * Once, at start-up (#2041): every submission whose `submittedBy` is still
   * a username gets `IdentityManager.convertReference`'s answer, the name
   * kept as `submitterName` for showing, one write per submission file,
   * under the system context: that user's identity `@id`, or `orphan:<name>`
   * when the name has no account (nobody's from then on: a later account
   * with that name never takes it over). `@id`s, orphans, `anonymous` and
   * the system principal are left alone, so a second start writes nothing.
   * Orphans are reported, counts only: a log line and the admin dashboard's
   * needs-attention list ({@link getManagerStatus}). When the identity store
   * cannot answer, the pass is postponed to the next start, reported the same
   * way.
   */
  private async convertSubmittersToIdentityIds(): Promise<void> {
    const identities = this.engine?.getManager('IdentityManager') as IdentityManager | null | undefined;
    this.attention = null;
    if (!identities) return;
    const postponed = 'Form submitters were not converted to identity @ids: identity store unavailable, conversion postponed to the next start (#2041)';
    const plain = 'Some form submissions still name who sent them the old way, because the contacts were not available when the site started. Restart the site to try again.';
    if (!identities.canAnswer()) {
      this.attention = plain;
      console.warn(`[FormsDataManager] ${postponed}`);
      return;
    }
    const ctx = this.host.systemContext('forms: convert submitters from username to identity @id (#2041)');
    let converted = 0, orphans = 0;
    try {
      for (const s of await this.getSubmissions()) {
        if (typeof s.submittedBy !== 'string') continue;
        const { value, outcome } = await identities.convertReference(ctx, s.submittedBy);
        if (outcome === 'orphan' || outcome === 'orphaned') orphans++;
        if (outcome === 'converted') converted++;
        if (value === s.submittedBy) continue;
        const filePath = path.join(this.dataPath, 'submissions', s.formId, `${s.id}.json`);
        const tmp = `${filePath}.tmp`;
        await fsp.writeFile(tmp, JSON.stringify({ ...s, submittedBy: value, submitterName: s.submitterName ?? s.submittedBy }, null, 2), 'utf8');
        await fsp.rename(tmp, filePath);
      }
    } catch (error) {
      this.attention = plain;
      console.warn(`[FormsDataManager] ${postponed}: ${(error as Error).message}`);
      return;
    }
    if (converted > 0) console.info(`[FormsDataManager] Converted ${converted} submitter(s) from username to identity @id (#2041)`);
    if (orphans > 0) {
      // #2097: an orphan is the intended final state and needs nothing from an administrator, so it is logged at info and never marked needs-attention.
      console.info(`[FormsDataManager] ${orphans} form submission(s) are orphaned: their submitter's username has no account (#2041)`);
    }
  }

  /** Read by the admin dashboard (`Engine.getDegradedManagers`): needs attention while submitters are not converted (#2041); orphans are not (#2097). */
  getManagerStatus(): ManagerStatus {
    return this.attention
      ? { state: 'degraded', kind: 'attention', reason: this.attention }
      : { state: 'ready' };
  }

  private async loadDefinitions(): Promise<void> {
    const defsDir = path.join(this.dataPath, 'definitions');
    let files: string[];
    try {
      files = (await fsp.readdir(defsDir)).filter(f => f.endsWith('.json'));
    } catch {
      return;
    }

    for (const file of files) {
      try {
        const raw = await fsp.readFile(path.join(defsDir, file), 'utf8');
        const json: unknown = JSON.parse(raw);
        const result = FormDefinitionSchema.safeParse(json);
        if (!result.success) {
          console.warn(`[FormsDataManager] Invalid form definition ${file}:`, result.error.format());
          continue;
        }
        this.definitions.set(result.data.id, result.data);
      } catch (err) {
        console.warn(`[FormsDataManager] Failed to load definition ${file}:`, (err as Error).message);
      }
    }
    console.info(`[FormsDataManager] Loaded ${this.definitions.size} form definition(s)`);
  }

  getDefinition(formId: string): FormDefinition | undefined {
    return this.definitions.get(formId);
  }

  getAllDefinitions(): FormDefinition[] {
    return Array.from(this.definitions.values());
  }

  async saveSubmission(submission: Omit<FormSubmission, 'id'> & { id?: string }): Promise<FormSubmission> {
    const full: FormSubmission = {
      ...submission,
      id: submission.id ?? uuidv4(),
      status: submission.status ?? 'pending'
    };

    const dir = path.join(this.dataPath, 'submissions', full.formId);
    await fsp.mkdir(dir, { recursive: true });

    const filePath = path.join(dir, `${full.id}.json`);
    const tmp = `${filePath}.tmp`;
    await fsp.writeFile(tmp, JSON.stringify(full, null, 2), 'utf8');
    await fsp.rename(tmp, filePath);
    return full;
  }

  async getSubmissions(formId?: string): Promise<FormSubmission[]> {
    const subsDir = path.join(this.dataPath, 'submissions');
    const submissions: FormSubmission[] = [];

    try {
      const formDirs = formId
        ? [formId]
        : await fsp.readdir(subsDir);

      for (const fid of formDirs) {
        const dir = path.join(subsDir, fid);
        try {
          const stat = await fsp.stat(dir);
          if (!stat.isDirectory()) continue;
          const files = (await fsp.readdir(dir)).filter(f => f.endsWith('.json'));
          for (const file of files) {
            try {
              const raw = await fsp.readFile(path.join(dir, file), 'utf8');
              const parsed = JSON.parse(raw) as FormSubmission;
              submissions.push(parsed);
            } catch { /* skip corrupt files */ }
          }
        } catch { /* skip missing dirs */ }
      }
    } catch { /* no submissions dir yet */ }

    return submissions.sort((a, b) => b.submittedAt.localeCompare(a.submittedAt));
  }

  async updateStatus(submissionId: string, formId: string, status: SubmissionStatus, notes?: string): Promise<boolean> {
    const filePath = path.join(this.dataPath, 'submissions', formId, `${submissionId}.json`);
    try {
      const raw = await fsp.readFile(filePath, 'utf8');
      const submission = JSON.parse(raw) as FormSubmission;
      submission.status = status;
      if (notes !== undefined) submission.notes = notes;
      const tmp = `${filePath}.tmp`;
      await fsp.writeFile(tmp, JSON.stringify(submission, null, 2), 'utf8');
      await fsp.rename(tmp, filePath);
      return true;
    } catch {
      return false;
    }
  }

  /** One stored submission, or null when there is none. */
  async getSubmission(formId: string, submissionId: string): Promise<FormSubmission | null> {
    if (!/^[a-z0-9-]+$/.test(formId) || !/^[0-9a-f-]+$/i.test(submissionId)) return null;
    try {
      return JSON.parse(await fsp.readFile(path.join(this.dataPath, 'submissions', formId, `${submissionId}.json`), 'utf8')) as FormSubmission;
    } catch {
      return null;
    }
  }

  /**
   * Remove one stored submission (#2072): only one this add-on just saved for
   * a request it then could not file, so the submission is not left behind.
   */
  async discardSubmission(formId: string, submissionId: string): Promise<void> {
    if (!/^[a-z0-9-]+$/.test(formId) || !/^[0-9a-f-]+$/i.test(submissionId)) return;
    await fsp.rm(path.join(this.dataPath, 'submissions', formId, `${submissionId}.json`), { force: true });
  }

  async getSubmissionCount(formId: string): Promise<number> {
    return (await this.submissionFiles(formId)).length;
  }

  /** The stored submission files of one form; none when it has no folder. */
  private async submissionFiles(formId: string): Promise<string[]> {
    try {
      return (await fsp.readdir(path.join(this.dataPath, 'submissions', formId))).filter(f => f.endsWith('.json'));
    } catch {
      return [];
    }
  }

  /**
   * Remove every stored submission of one form (#1973), so the form can be
   * deleted. Any form: built on the site, provided by an add-on, or one its
   * add-on no longer provides; the definition is not touched. The
   * `submission-clear` record (who, which form, how many) is written first
   * and is declared on-failure: refuse, so a record that cannot be written
   * leaves every submission in place. Only the files counted are removed: one
   * submitted while this runs is kept.
   *
   * @param formId - The form whose submissions are removed
   * @param ctx - Who is clearing them
   * @returns How many were removed; 0 records nothing
   * @throws When the form id is not a form id, or the record cannot be written
   */
  async clearSubmissions(formId: string, ctx: ActorContext): Promise<number> {
    if (!/^[a-z0-9-]+$/.test(formId)) throw new Error(`clearSubmissions: '${formId}' is not a form id`);
    const files = await this.submissionFiles(formId);
    if (files.length === 0) return 0;

    const who = this.host.actorOf(ctx);
    const providedBy = this.definitions.get(formId)?.providedBy;
    await this.host.recordAuditEvent(this.engine?.getManager('AuditManager') as AuditEventSink | null | undefined, {
      eventType: this.host.addonAuditEventName('submission-clear'),
      ...who,
      action: 'submission-clear',
      result: 'success',
      severity: 'high',
      resource: formId,
      resourceType: 'form',
      metadata: { formId, count: files.length, ...(providedBy ? { providedBy } : {}), ...who.metadata }
    }, (err) => console.warn(`[FormsDataManager] audit record failed for submission-clear of '${formId}':`, err));

    const dir = path.join(this.dataPath, 'submissions', formId);
    for (const file of files) await fsp.rm(path.join(dir, file), { force: true });
    await fsp.rmdir(dir).catch(() => undefined); // kept when something arrived meanwhile
    console.info(`[FormsDataManager] ${files.length} submission(s) of '${formId}' cleared by ${who.user}`);
    return files.length;
  }

  /**
   * Write a definition built on this site: the form builder's door. A form an
   * add-on provides is refused (#1973), whether the save would change, rename
   * or overwrite it, and a definition cannot claim `providedBy` this way.
   *
   * @param form - The definition to write
   * @param ctx - Who is saving it
   * @throws {ProvidedFormError} When the stored form, or the definition, is an add-on's
   */
  async saveDefinition(form: FormDefinition, ctx: ActorContext): Promise<void> {
    const live = this.definitions.get(form.id);
    if (live?.providedBy) throw new ProvidedFormError(live);
    if (form.providedBy) throw new ProvidedFormError(form);
    await this.writeDefinition(form);
    console.info(`[FormsDataManager] form '${form.id}' saved by ${this.host.actorOf(ctx).user}`);
  }

  /**
   * Register a form an add-on provides (#1973). Call it from the add-on's
   * `register()` at every start, with the definition as this release ships it.
   * The stored copy carries `providedBy: { addon, version }`, `version` being
   * the installed add-on's package.json version, and the add-on's form wins:
   *
   * - No copy on this site: it is written.
   * - The installed add-on is newer than `providedBy.version`, or the copy has
   *   no `providedBy` (saved before #1973): it is replaced. Nothing compares
   *   the copy for edits; a form an add-on provides is read-only on the site.
   * - The same version: nothing is written, unless the definition differs
   *   from the copy (#2567). An add-on may build a definition from the site's
   *   configuration at start, and the copy follows it at that start.
   * - The installed add-on is older: the copy is kept, with an error in the
   *   log and a notice to administrators naming the form and both versions.
   *
   * Throws when the definition does not parse, or the add-on's version is
   * unknown or not x.y.z, so an add-on author sees it at the first start.
   *
   * @param addon - The add-on's slug
   * @param definition - The definition the add-on ships; keys with a default
   *   (`store`, `notify`, ...) may be left out
   * @param ctx - Who is registering it: the add-on's boot context, `host.systemContext(reason)`
   * @returns What was done with the site's copy
   */
  async registerShippedForm(addon: string, definition: z.input<typeof FormDefinitionSchema>, ctx: ActorContext): Promise<ShippedFormResult> {
    if (!isActorContext(ctx)) {
      // An add-on built before #1973 passes no context, or the old options object.
      console.warn(`[FormsDataManager] ${addon} registered a form without a context; pass host.systemContext(reason) as the third argument`);
      ctx = this.host.systemContext(`${addon}: register a form it provides`);
    }
    const { providedBy: _ignored, ...parsed } = FormDefinitionSchema.parse(definition);
    const version = this.addonVersion(addon);
    const ids = this.registeredThisBoot.get(addon) ?? new Set<string>();
    ids.add(parsed.id);
    this.registeredThisBoot.set(addon, ids);
    const stored: FormDefinition = { ...parsed, providedBy: { addon, version } };
    const who = this.host.actorOf(ctx).user;

    const live = this.definitions.get(parsed.id);
    if (live?.providedBy && live.providedBy.addon !== addon) {
      console.error(`[FormsDataManager] form '${parsed.id}' not registered for ${addon}: ${live.providedBy.addon} provides it`);
      return 'refused';
    }
    const was = live?.providedBy?.version;
    // A stored version that is not x.y.z cannot be compared; the add-on's form wins.
    const same = live !== undefined && sameDefinition(live, stored);
    if (live && was !== undefined && isVersion(this.host.isAtLeast, was) && this.host.isAtLeast(was, version)) {
      if (this.host.isAtLeast(version, was)) {
        if (same) return 'unchanged';
      } else {
        await this.noticeOlder(addon, live, was, version);
        return 'refused';
      }
    }
    await this.writeDefinition(stored);
    const how = !live ? 'saved'
      : was === undefined ? 'replaced (the copy named no version)'
        : was === version ? 'replaced (the definition changed at the same version)'
          : `replaced (was ${was})`;
    console.info(`[FormsDataManager] form '${parsed.id}' from ${addon} ${version} ${how}, by ${who}`);
    return live ? 'replaced' : 'saved';
  }

  /**
   * The add-on that no longer provides a form, or undefined (#1973). A form
   * an add-on provided is orphaned when that add-on did not load this boot,
   * or loaded without registering the form. Nothing is orphaned until core
   * says every add-on has had its turn to load (`AddonsManager.addonsLoaded`):
   * before that, a form not registered yet may still be.
   *
   * @param formId - The form
   * @returns The add-on named in its `providedBy`, when it no longer provides it
   */
  orphanedFrom(formId: string): string | undefined {
    const addon = this.definitions.get(formId)?.providedBy?.addon;
    if (!addon) return undefined;
    const addons = this.engine?.getManager('AddonsManager') as {
      addonsLoaded?(): boolean;
      isLoaded?(slug: string): boolean;
    } | null | undefined;
    if (!addons?.addonsLoaded?.()) return undefined;
    if (addons.isLoaded?.(addon) && this.registeredThisBoot.get(addon)?.has(formId)) return undefined;
    return addon;
  }

  /** The installed add-on's version, from core's add-on registry; throws when it is unknown or not x.y.z. */
  private addonVersion(addon: string): string {
    const addons = this.engine?.getManager('AddonsManager') as { getAddonVersion?(slug: string): string | undefined } | null | undefined;
    const version = addons?.getAddonVersion?.(addon);
    if (!version) throw new Error(`registerShippedForm: no installed add-on '${addon}', so its version is unknown`);
    if (!isVersion(this.host.isAtLeast, version)) throw new Error(`registerShippedForm: ${addon}'s version '${version}' is not x.y.z`);
    return version;
  }

  /**
   * An add-on older than the one that wrote a form's copy (#1973): the copy is
   * kept, an error is logged, and administrators (whoever holds `admin-system`)
   * are told, at each start until the add-on is upgraded. Never throws: a
   * notice that cannot be sent is logged.
   */
  private async noticeOlder(addon: string, live: FormDefinition, stored: string, installed: string): Promise<void> {
    const name = `"${live.title}" (${live.id})`;
    const title = `Form ${name} not updated: ${addon} ${installed} is older than ${stored}`;
    const message = `The form ${name} on this site was written by ${addon} ${stored}. The installed ${addon} is ${installed}, an older version, so the form is kept as ${stored} wrote it. Install ${addon} ${stored} or later to update it.`;
    console.error(`[FormsDataManager] ${title}. ${message}`);
    try {
      const notifications = this.engine?.getManager('NotificationManager') as {
        createNotification(n: { type: string; level: string; title: string; message: string; targetUsers: string[] }): Promise<unknown>;
      } | null | undefined;
      if (!notifications) return;
      // An empty target list means every user, so nobody to tell is log-only.
      // Whoever holds admin-system, asked of the PDP (#1813), never a role name.
      const pdp = this.engine?.getManager('PolicyDecisionPoint') as Pick<PolicyDecisionPoint, 'usersHolding'> | null | undefined;
      const admins = (await pdp?.usersHolding('admin-system')) ?? [];
      if (admins.length === 0) {
        console.error(`[FormsDataManager] no user holds admin-system; '${live.id}' reported in the log only`);
        return;
      }
      await notifications.createNotification({ type: 'system', level: 'warning', title, message, targetUsers: admins });
    } catch (err) {
      console.error(`[FormsDataManager] could not notify administrators about form '${live.id}':`, (err as Error).message);
    }
  }

  private async writeDefinition(form: FormDefinition): Promise<void> {
    const filePath = path.join(this.dataPath, 'definitions', `${form.id}.json`);
    const tmp = `${filePath}.tmp`;
    await fsp.writeFile(tmp, JSON.stringify(form, null, 2), 'utf8');
    await fsp.rename(tmp, filePath);
    this.definitions.set(form.id, form);
  }

  /**
   * Delete a definition. A form an add-on still provides is refused (#1973);
   * one it no longer provides (see {@link orphanedFrom}) may be deleted, and
   * is written again if the add-on ships it again. Submissions are not touched.
   *
   * @param formId - The form to delete
   * @param ctx - Who is deleting it
   * @returns False when there is no such form
   * @throws {ProvidedFormError} When an add-on still provides the form
   */
  async deleteDefinition(formId: string, ctx: ActorContext): Promise<boolean> {
    const live = this.definitions.get(formId);
    if (live?.providedBy && !this.orphanedFrom(formId)) throw new ProvidedFormError(live);
    const filePath = path.join(this.dataPath, 'definitions', `${formId}.json`);
    try {
      await fsp.unlink(filePath);
      this.definitions.delete(formId);
      console.info(`[FormsDataManager] form '${formId}' deleted by ${this.host.actorOf(ctx).user}`);
      return true;
    } catch {
      return false;
    }
  }

  async reloadDefinition(formId: string): Promise<FormDefinition | undefined> {
    const filePath = path.join(this.dataPath, 'definitions', `${formId}.json`);
    try {
      const raw = await fsp.readFile(filePath, 'utf8');
      const json: unknown = JSON.parse(raw);
      const result = FormDefinitionSchema.safeParse(json);
      if (!result.success) {
        console.warn(`[FormsDataManager] Invalid form definition ${formId}.json:`, result.error.format());
        return undefined;
      }
      this.definitions.set(result.data.id, result.data);
      return result.data;
    } catch {
      return undefined;
    }
  }

}
