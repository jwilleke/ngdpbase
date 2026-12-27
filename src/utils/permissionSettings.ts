/**
 * The admin permissions screen (#1639): every permission entry with its
 * source, its audit and step-up settings, and the roles and policies that
 * grant it; and the change one row may make to those settings.
 *
 * Reads only. The route writes through ConfigurationManager.setProperty, the
 * one config writer, so a change is a config-change record (#1150).
 *
 * A permission entry is the one declaration of its action (#1638):
 * `audit` says whether and how using it is recorded, `step-up: true` says
 * using it needs a fresh sign-in. The refusals here are the boot check's
 * (AuditManager.initialize, #1205): an on-failure rule outside
 * refuse | continue, and an enabled event nothing in this build emits.
 */

import { AUDIT_EVENT_NAME_PATTERN, auditEventNames } from './auditEventNames.js';
import { AUDIT_EVENTS_KEY, PERMISSION_DEFINITIONS_KEY, auditDeclarationsFrom, type AuditEventsSource } from './auditRegistry.js';
import { enabledEntries, isPlainObject } from './configFiles.js';
import { isGrantable, permissionLabel } from './permissionCatalog.js';
import type { Policy } from '../types/Policy.js';

export { PERMISSION_DEFINITIONS_KEY };

/** The reads the screen needs from ConfigurationManager (#1190: nothing else reads configuration). */
export interface PermissionConfigReader {
  getProperty(key: string, defaultValue?: unknown): unknown;
  getDefaultProperty(key: string, defaultValue?: unknown): unknown;
  getDeclaredProperty(key: string, defaultValue?: unknown): unknown;
  getCustomProperty(key: string): unknown;
}

export type PermissionSource = 'shipped' | 'add-on' | 'custom';

export interface PermissionGrantLine {
  /** Who the policy names: a role, a job, `authenticated` or `anyone`. */
  subjectType: string;
  subject: string;
  policy: string;
  effect: 'allow' | 'deny';
  /** True when the policy applies to some resources only. */
  limited: boolean;
}

export interface PermissionRow {
  name: string;
  label: string;
  description: string;
  source: PermissionSource;
  /** The site's custom file changes this entry. */
  customised: boolean;
  grantable: boolean;
  /** The entry declares an audit event. */
  auditDeclared: boolean;
  /** The audit event fires: declared, and not `enabled: false`. */
  auditEnabled: boolean;
  onFailure: string;
  /** A pre-#1638 `ngdpbase.audit.events` entry sets this event, and wins over the permission's own audit. */
  auditOverriddenByLegacy: boolean;
  stepUp: boolean;
  /** The retired `ngdpbase.auth.step-up.permissions` list still names it, so step-up applies whatever the flag says. */
  stepUpByLegacyList: boolean;
  grants: PermissionGrantLine[];
}

const asMap = (value: unknown): Record<string, unknown> => (isPlainObject(value) ? value : {});

/** Every permission entry in force, sorted by name. */
export function permissionRows(config: PermissionConfigReader, policies: readonly Policy[]): PermissionRow[] {
  const live = asMap(config.getProperty(PERMISSION_DEFINITIONS_KEY, {}));
  const shipped = asMap(config.getDefaultProperty(PERMISSION_DEFINITIONS_KEY, {}));
  const declared = asMap(config.getDeclaredProperty(PERMISSION_DEFINITIONS_KEY, {}));
  const custom = asMap(config.getCustomProperty(PERMISSION_DEFINITIONS_KEY));
  const legacyEvents = asMap(config.getProperty(AUDIT_EVENTS_KEY, {}));
  const effectiveAudit = auditDeclarationsFrom((key, fallback) => config.getProperty(key, fallback));
  const legacyStepUp = new Set(enabledEntries(asMap(config.getProperty('ngdpbase.auth.step-up', {})).permissions));
  const grants = grantsByPermission(policies, Object.keys(live));

  return Object.entries(live)
    .filter(([, entry]) => isPlainObject(entry))
    .map(([name, raw]) => {
      const entry = raw as Record<string, unknown>;
      const own = isPlainObject(entry.audit) ? (entry.audit) : null;
      const effective = effectiveAudit[name] as unknown as Record<string, unknown> | undefined;
      const audit = effective ?? own;
      const source: PermissionSource = Object.hasOwn(shipped, name) ? 'shipped' : Object.hasOwn(declared, name) ? 'add-on' : 'custom';
      return {
        name,
        label: permissionLabel(entry) ?? name,
        description: typeof entry.description === 'string' ? entry.description : '',
        source,
        customised: Object.hasOwn(custom, name),
        grantable: isGrantable(entry),
        auditDeclared: audit !== null && audit !== undefined,
        auditEnabled: !!audit && audit.enabled !== false,
        onFailure: audit && typeof audit['on-failure'] === 'string' ? (audit['on-failure']) : '',
        auditOverriddenByLegacy: Object.hasOwn(legacyEvents, name),
        stepUp: entry['step-up'] === true,
        stepUpByLegacyList: legacyStepUp.has(name),
        grants: grants[name] ?? []
      };
    })
    .sort((a, b) => a.name.localeCompare(b.name));
}

/** Which policies name each permission, and for whom. A policy action of `*` names every permission. */
export function grantsByPermission(policies: readonly Policy[], names: readonly string[] = []): Record<string, PermissionGrantLine[]> {
  const out: Record<string, PermissionGrantLine[]> = {};
  const everyone: PermissionGrantLine[] = [];
  for (const policy of policies) {
    const effect: 'allow' | 'deny' = policy.effect === 'deny' ? 'deny' : 'allow';
    const limited = !(!policy.resources || policy.resources.length === 0 || policy.resources.some((r) => r.type === 'page' && r.pattern === '*'));
    for (const s of policy.subjects ?? []) {
      const line: PermissionGrantLine = {
        subjectType: s.type,
        subject: s.type === 'role' || s.type === 'job' ? String(s.value ?? '') : s.type,
        policy: policy.name || policy.id,
        effect,
        limited
      };
      for (const action of policy.actions ?? []) {
        if (action === '*') {
          if (!everyone.includes(line)) everyone.push(line);
          continue;
        }
        (out[action] ??= []).push(line);
      }
    }
  }
  if (everyone.length > 0) {
    for (const name of new Set([...names, ...Object.keys(out)])) out[name] = [...(out[name] ?? []), ...everyone];
  }
  for (const lines of Object.values(out)) {
    lines.sort((a, b) => a.subject.localeCompare(b.subject) || a.policy.localeCompare(b.policy));
  }
  return out;
}

/** What one row asks to change. A field left undefined is not changed. */
export interface PermissionSettingsChange {
  auditEnabled?: boolean;
  onFailure?: string;
  stepUp?: boolean;
}

export type PermissionChangeResult =
  | { ok: true; custom: Record<string, unknown> | null; changed: boolean }
  | { ok: false; reason: string };

/**
 * The custom-layer value of `ngdpbase.permissions.definitions` after the
 * change, or the reason the change is refused. Only the changed fields are
 * written into the custom entry, so later shipped changes to its other
 * fields still arrive.
 */
export function planPermissionChange(
  config: PermissionConfigReader,
  name: string,
  change: PermissionSettingsChange
): PermissionChangeResult {
  const live = asMap(config.getProperty(PERMISSION_DEFINITIONS_KEY, {}));
  if (!Object.hasOwn(live, name) || !isPlainObject(live[name])) {
    return { ok: false, reason: `'${name}' is not a permission this site declares.` };
  }
  const entry = live[name];
  const customMap = asMap(config.getCustomProperty(PERMISSION_DEFINITIONS_KEY));
  const customEntry = asMap(customMap[name]);

  const touchesAudit = change.auditEnabled !== undefined || change.onFailure !== undefined;
  if (touchesAudit && Object.hasOwn(asMap(config.getProperty(AUDIT_EVENTS_KEY, {})), name)) {
    return {
      ok: false,
      reason: `The audit settings of '${name}' are set in ${AUDIT_EVENTS_KEY} in the site's configuration, which wins over the permission entry (#1638). Change them there.`
    };
  }
  if (change.stepUp === false && enabledEntries(asMap(config.getProperty('ngdpbase.auth.step-up', {})).permissions).includes(name)) {
    return {
      ok: false,
      reason: `Step-up for '${name}' is set in the retired ngdpbase.auth.step-up.permissions list, which is still honoured (#1638). Remove it there.`
    };
  }

  const nextCustomEntry: Record<string, unknown> = { ...customEntry };
  let changed = false;

  if (touchesAudit) {
    const own = isPlainObject(entry.audit) ? (entry.audit) : null;
    const currentEnabled = own !== null && own.enabled !== false;
    const currentRule = own && typeof own['on-failure'] === 'string' ? (own['on-failure']) : '';
    const nextEnabled = change.auditEnabled ?? currentEnabled;
    // Turning auditing on for an entry that never declared it needs a failure rule; continue is the rule for an event nobody decided.
    const nextRule = change.onFailure ?? (currentRule || (nextEnabled ? 'continue' : ''));

    if (nextRule !== '' && nextRule !== 'refuse' && nextRule !== 'continue') {
      return { ok: false, reason: `The on-failure rule for '${name}' must be refuse or continue.` };
    }
    if (nextEnabled && nextRule === '') {
      return { ok: false, reason: `The on-failure rule for '${name}' must be refuse or continue.` };
    }
    if (nextEnabled) {
      if (!AUDIT_EVENT_NAME_PATTERN.test(name)) {
        return { ok: false, reason: `'${name}' is not a {target}-{action} name, so its audit event cannot be switched on.` };
      }
      const declaredSource: AuditEventsSource = (key, fallback) => config.getDeclaredProperty(key, fallback);
      const known = new Set<string>([...auditEventNames(), ...Object.keys(auditDeclarationsFrom(declaredSource))]);
      if (!known.has(name)) {
        return {
          ok: false,
          reason: `Audit for '${name}' cannot be switched on: nothing in this build emits it, because neither the shipped defaults nor an enabled add-on declares it. The site would start in maintenance mode.`
        };
      }
    }
    const nextAudit: Record<string, unknown> = { ...asMap(customEntry.audit) };
    if (nextEnabled !== currentEnabled) {
      nextAudit.enabled = nextEnabled;
      changed = true;
    }
    if (nextRule !== '' && nextRule !== currentRule) {
      nextAudit['on-failure'] = nextRule;
      changed = true;
    }
    // A new audit block with enabled omitted fires, so one created while switched off says so.
    if (changed && own === null && !nextEnabled) nextAudit.enabled = false;
    if (Object.keys(nextAudit).length > 0) nextCustomEntry.audit = nextAudit;
  }

  if (change.stepUp !== undefined && change.stepUp !== (entry['step-up'] === true)) {
    nextCustomEntry['step-up'] = change.stepUp;
    changed = true;
  }

  if (!changed) return { ok: true, custom: null, changed: false };
  return { ok: true, custom: { ...customMap, [name]: nextCustomEntry }, changed: true };
}
