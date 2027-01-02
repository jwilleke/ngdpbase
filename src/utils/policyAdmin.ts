/**
 * The admin policies screen (#1640): the policies in force with their source,
 * and the change one row may make to the site's own entries of
 * `ngdpbase.access.policies`.
 *
 * Reads and plans only. The route writes through ConfigurationManager.setProperty,
 * the one config writer, so a change is a config-change record (#1150). Lists
 * merge by `id` between the layers, so a change to a shipped or add-on policy is
 * a full copy with the same `id` in the custom layer, and "reset" drops it.
 */

import { isDeepStrictEqual } from 'node:util';
import { isPlainObject, mergeArrays } from './configFiles.js';
import type { Policy } from '../types/Policy.js';

export const POLICIES_KEY = 'ngdpbase.access.policies';

const ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$/;

/** The reads the screen needs from ConfigurationManager (#1190: nothing else reads configuration). */
export interface PolicyConfigReader {
  getProperty(key: string, defaultValue?: unknown): unknown;
  getDefaultProperty(key: string, defaultValue?: unknown): unknown;
  getDeclaredProperty(key: string, defaultValue?: unknown): unknown;
  getCustomProperty(key: string): unknown;
}

export type PolicySource = 'shipped' | 'add-on' | 'custom';

export interface PolicyRow {
  id: string;
  name: string;
  description: string;
  source: PolicySource;
  /** The site's custom file holds a copy that replaces the shipped or add-on policy. */
  customised: boolean;
  /** `"enabled": false`: stored, and not in force. */
  disabled: boolean;
  effect: 'allow' | 'deny';
  subjects: string[];
  resources: string[];
  actions: string[];
  condition: string;
  /** Only a policy that exists in the custom layer alone is deleted; a built-in one is disabled. */
  removable: boolean;
}

const asList = (value: unknown): Record<string, unknown>[] => (Array.isArray(value) ? value.filter(isPlainObject) : []);
const idOf = (p: Record<string, unknown>): string | undefined => (typeof p.id === 'string' ? p.id : undefined);

/** Every policy in the stored list (disabled ones included), in configuration order. */
export function policyRows(config: PolicyConfigReader): PolicyRow[] {
  const shipped = new Set(asList(config.getDefaultProperty(POLICIES_KEY, [])).map(idOf));
  const declared = new Set(asList(config.getDeclaredProperty(POLICIES_KEY, [])).map(idOf));
  const custom = new Set(asList(config.getCustomProperty(POLICIES_KEY)).map(idOf));
  return asList(config.getProperty(POLICIES_KEY, []))
    .filter((p) => idOf(p) !== undefined)
    .map((raw) => {
      const p = raw as unknown as Policy;
      const source: PolicySource = shipped.has(p.id) ? 'shipped' : declared.has(p.id) ? 'add-on' : 'custom';
      return {
        id: p.id,
        name: typeof p.name === 'string' ? p.name : '',
        description: typeof p.description === 'string' ? p.description : '',
        source,
        customised: source !== 'custom' && custom.has(p.id),
        disabled: p.enabled === false,
        effect: p.effect === 'deny' ? 'deny' : 'allow',
        subjects: (Array.isArray(p.subjects) ? p.subjects : []).map((s) => (s.value ? `${s.type}:${s.value}` : s.type)),
        resources: (Array.isArray(p.resources) ? p.resources : []).map((r) => `${r.type}:${r.pattern}`),
        actions: Array.isArray(p.actions) ? p.actions.map(String) : [],
        condition: p.condition ? JSON.stringify(p.condition) : '',
        removable: source === 'custom'
      };
    });
}

/** The policies whose actions name a permission or `*`, disabled ones included and marked. */
export function policiesForPermission(config: PolicyConfigReader, permission: string): PolicyRow[] {
  return policyRows(config).filter((r) => r.actions.includes(permission) || r.actions.includes('*'));
}

export type PolicyChange =
  | { action: 'add' | 'edit'; policy: Record<string, unknown> }
  | { action: 'disable' | 'enable' | 'remove' | 'reset'; id: string };

export type PolicyChangeResult =
  | { ok: true; custom: Record<string, unknown>[] | undefined; changed: boolean }
  | { ok: false; reason: string };

/**
 * The custom-layer value of `ngdpbase.access.policies` after the change
 * (`undefined` when nothing is left, which takes the key out of the custom file),
 * or the reason the change is refused. The merged list that would be in force
 * goes through the validator, and only the changed policy's problems refuse it,
 * so an unrelated policy that is already wrong does not lock the screen.
 */
export function planPolicyChange(
  config: PolicyConfigReader,
  validator: { policyProblems(policies: unknown): string[] },
  change: PolicyChange
): PolicyChangeResult {
  const declared = asList(config.getDeclaredProperty(POLICIES_KEY, []));
  const custom = asList(config.getCustomProperty(POLICIES_KEY));
  const id = 'policy' in change ? idOf(change.policy) : change.id;
  if (!id) return { ok: false, reason: 'A policy needs an id.' };
  const base = declared.find((p) => idOf(p) === id);
  const own = custom.find((p) => idOf(p) === id);
  const current = own ?? base;

  const without = custom.filter((p) => idOf(p) !== id);
  /** The custom list with `next` in the place of the site's copy of `id`, or dropped when it is the built-in policy again. */
  const withCopy = (next: Record<string, unknown>): Record<string, unknown>[] => {
    if (base && isDeepStrictEqual(next, base)) return without;
    return own ? custom.map((p) => (idOf(p) === id ? next : p)) : [...custom, next];
  };
  const stripEnabled = (p: Record<string, unknown>): Record<string, unknown> => {
    const { enabled: _enabled, ...rest } = p;
    return rest;
  };

  let next: Record<string, unknown>[];
  switch (change.action) {
  case 'add': {
    if (!ID_PATTERN.test(id)) return { ok: false, reason: `The id '${id}' must be letters, digits, dots, dashes or underscores, at most 80, starting with a letter or digit.` };
    if (current) return { ok: false, reason: `A policy with the id '${id}' already exists.` };
    next = [...custom, change.policy];
    break;
  }
  case 'edit': {
    if (!current) return { ok: false, reason: `'${id}' is not a policy this site has.` };
    const edited = current.enabled === false ? { ...stripEnabled(change.policy), enabled: false } : stripEnabled(change.policy);
    next = withCopy(edited);
    break;
  }
  case 'disable': {
    if (!current) return { ok: false, reason: `'${id}' is not a policy this site has.` };
    if (current.enabled === false) return { ok: true, custom: custom.length > 0 ? custom : undefined, changed: false };
    next = withCopy({ ...current, enabled: false });
    break;
  }
  case 'enable': {
    if (!current) return { ok: false, reason: `'${id}' is not a policy this site has.` };
    if (current.enabled !== false) return { ok: true, custom: custom.length > 0 ? custom : undefined, changed: false };
    next = withCopy(stripEnabled(current));
    break;
  }
  case 'remove': {
    if (base) return { ok: false, reason: `'${id}' is a built-in policy and cannot be removed. Disable it instead.` };
    if (!own) return { ok: false, reason: `'${id}' is not a policy this site has.` };
    next = without;
    break;
  }
  case 'reset': {
    if (!base) return { ok: false, reason: `'${id}' is not a built-in policy, so there is nothing to reset to.` };
    if (!own) return { ok: false, reason: `'${id}' has no change in this site's configuration to reset.` };
    next = without;
    break;
  }
  }

  if (change.action === 'add' || change.action === 'edit') {
    const roles = roleNames(config);
    const subjects = Array.isArray(change.policy.subjects) ? change.policy.subjects : [];
    for (const s of subjects) {
      if (isPlainObject(s) && s.type === 'role' && typeof s.value === 'string' && !roles.has(s.value)) {
        return { ok: false, reason: `The role '${s.value}' is not defined in ngdpbase.roles.definitions.` };
      }
    }
  }
  const merged = next.length === 0 ? declared : mergeArrays(declared, next);
  const problems = validator.policyProblems(merged).filter((p) => p.startsWith(`'${id}':`));
  if (change.action !== 'remove' && change.action !== 'reset' && problems.length > 0) {
    return { ok: false, reason: problems.join('; ') };
  }
  return { ok: true, custom: next.length > 0 ? next : undefined, changed: !isDeepStrictEqual(next, custom) };
}

function roleNames(config: PolicyConfigReader): Set<string> {
  const defs = config.getProperty('ngdpbase.roles.definitions', {});
  const out = new Set<string>();
  if (!isPlainObject(defs)) return out;
  for (const [key, def] of Object.entries(defs)) {
    out.add(key);
    if (isPlainObject(def) && typeof def.name === 'string') out.add(def.name);
  }
  return out;
}

const lines = (value: unknown): string[] =>
  (typeof value === 'string' ? value : '').split(/\r?\n/).map((l) => l.trim()).filter((l) => l !== '');

/**
 * A policy from the form's fields: one subject, resource or action per line
 * (`role:editor`, `authenticated`, `page:Secret*`, `page-read`), the condition as JSON.
 * `existing` is the policy being edited: fields the form does not show are kept.
 */
export function policyFromForm(
  body: Record<string, unknown>,
  existing?: Record<string, unknown>
): { ok: true; policy: Record<string, unknown> } | { ok: false; reason: string } {
  const text = (v: unknown): string => (typeof v === 'string' ? v.trim() : '');
  const id = text(body.id);
  if (!id) return { ok: false, reason: 'A policy needs an id.' };
  const effect = text(body.effect);
  if (effect !== 'allow' && effect !== 'deny') return { ok: false, reason: 'The effect must be allow or deny.' };
  const actions = lines(body.actions);
  if (actions.length === 0) return { ok: false, reason: 'A policy needs at least one permission.' };
  const subjects = lines(body.subjects).map((l) => {
    const at = l.indexOf(':');
    return at < 0 ? { type: l } : { type: l.slice(0, at).trim(), value: l.slice(at + 1).trim() };
  });
  if (subjects.length === 0) return { ok: false, reason: 'A policy needs at least one subject; write anyone to name everyone.' };
  const resources: { type: string; pattern: string }[] = [];
  for (const l of lines(body.resources)) {
    const at = l.indexOf(':');
    if (at < 1 || at === l.length - 1) return { ok: false, reason: `The resource '${l}' must be written type:pattern, for example page:*.` };
    resources.push({ type: l.slice(0, at).trim(), pattern: l.slice(at + 1).trim() });
  }
  const policy: Record<string, unknown> = { ...existing, id, effect, subjects, actions };
  for (const key of ['name', 'description'] as const) {
    if (text(body[key])) policy[key] = text(body[key]);
    else delete policy[key];
  }
  if (resources.length === 0) return { ok: false, reason: 'A policy needs at least one resource, for example page:*.' };
  policy.resources = resources;
  const condition = text(body.condition);
  if (condition) {
    try {
      const parsed: unknown = JSON.parse(condition);
      if (!isPlainObject(parsed)) return { ok: false, reason: 'The condition must be a JSON object.' };
      policy.condition = parsed;
    } catch {
      return { ok: false, reason: 'The condition is not valid JSON.' };
    }
  } else delete policy.condition;
  return { ok: true, policy };
}
