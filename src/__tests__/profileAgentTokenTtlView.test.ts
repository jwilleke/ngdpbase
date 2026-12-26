/**
 * #3002 — the New token form's Hours field on /profile used a hard-coded
 * max="24", so a site that raised ngdpbase.auth.agent-token.max-ttl-hours
 * (which POST /api/tokens honours) could not choose a longer token there.
 *
 * Renders the real profile.ejs as Express does, with header and footer stubbed.
 */
import ejs from 'ejs';
import path from 'path';
import { fileURLToPath } from 'url';
import { JSDOM } from 'jsdom';
import { describe, expect, test } from 'vitest';

const VIEWS = path.join(path.dirname(fileURLToPath(import.meta.url)), '../../views');

const user = {
  username: 'alice', email: 'alice@example.com', displayName: 'Alice', roles: ['reader'], isExternal: false,
  createdAt: '2026-01-01T00:00:00.000Z', lastLogin: null, profilePage: null, preferences: {}
};

function locals(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    pageName: '', title: 'Profile', csrfToken: 'csrf-value', error: null, success: null,
    user, permissions: ['page-read'],
    contactDetails: null, pendingEmail: null, contactDetailsSaved: null, contactDetailsError: null,
    consents: [], addonConsentPending: {}, credentials: [], credentialsUnavailable: false,
    connectedIdentities: [], connectableProviders: [], passkeyHost: 'localhost', approvedApps: [],
    delegations: [], proxyAccess: { given: [], actingFor: [], owner: 'alice', options: [], vaultBlocked: false },
    offerEmailSecondFactor: false, hasPassword: true,
    unusedVaultFiles: [], vaultRepairs: [], vaultRepairNotice: null, vaultRepairError: null,
    agentTokensEnabled: true, agentTokensCanExtend: false, captureStartsPrivate: false,
    availableTimezones: [], availableDateFormats: [],
    contributions: { privatePages: 0, pages: 0, edits: 0, comments: 0 },
    addonProfileSections: [], myShares: { active: 0, total: 0 },
    jsonForScript: (v: unknown) => JSON.stringify(v), pageUrl: (n: string) => `/view/${n}`, lockedUnless: () => '',
    nonce: 'n',
    ...over
  };
}

async function ttlField(over: Record<string, unknown> = {}): Promise<Element> {
  const html = await ejs.renderFile(path.join(VIEWS, 'profile.ejs'), locals(over), {
    includer: (original: string) => (original === 'header' || original === 'footer' ? { template: '' } : undefined) as never
  });
  const el = new JSDOM(html).window.document.getElementById('agent-token-ttl');
  expect(el).not.toBeNull();
  return el as Element;
}

describe('#3002 New token Hours field follows the configured TTL bounds', () => {
  test('a raised max-ttl-hours becomes the field max', async () => {
    const el = await ttlField({ agentTokenMaxTtlHours: 2160, agentTokenDefaultTtlHours: 24 });
    expect(el.getAttribute('max')).toBe('2160');
    expect(el.getAttribute('value')).toBe('24');
  });

  test('the initial value follows default-ttl-hours, never above the max', async () => {
    expect((await ttlField({ agentTokenMaxTtlHours: 2160, agentTokenDefaultTtlHours: 168 })).getAttribute('value')).toBe('168');
    expect((await ttlField({ agentTokenMaxTtlHours: 12, agentTokenDefaultTtlHours: 24 })).getAttribute('value')).toBe('12');
    expect((await ttlField({ agentTokenMaxTtlHours: 12, agentTokenDefaultTtlHours: 24 })).getAttribute('max')).toBe('12');
  });

  test('without the bounds passed, the field keeps the shipped default of 24', async () => {
    const el = await ttlField();
    expect(el.getAttribute('max')).toBe('24');
    expect(el.getAttribute('value')).toBe('24');
  });
});
