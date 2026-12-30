/**
 * #1494: App Health page-file compliance check — admin-only section with
 * per-row checkboxes, Select all, Convert to NCM, and native <dialog> preview.
 */

import { describe, it, expect } from 'vitest';
import AppHealthPluginModule from '../../plugins/AppHealthPlugin';
import { asExecuted } from '../../test-support/plugins';
import { ANONYMOUS_SUBJECT } from '../../managers/UserManager';
import type { PageComplianceResult } from '../../utils/pageCompliance';

const AppHealthPlugin = asExecuted(AppHealthPluginModule);

const ADMIN_USER = { username: 'admin', authenticated: true, roles: ['admin'] };
const REGULAR_USER = { username: 'alice', authenticated: true, roles: ['editor'] };

function makeContext(
  userContext: unknown,
  items: PageComplianceResult[] | Error | null,
  grantsAdmin = false
) {
  const asked: unknown[] = [];
  return {
    asked,
    engine: {
      getManager: (name: string) => {
        if (name === 'PageManager') {
          return {
            getAllPages: async () => ['BadPage', 'GoodPage'],
            getRecentChanges: async () => [
              { title: 'BadPage', lastModified: new Date().toISOString() },
              { title: 'GoodPage', lastModified: new Date().toISOString() }
            ],
            checkPageCompliance: async (who: unknown) => {
              asked.push(who);
              if (items instanceof Error) throw items;
              return items;
            }
          };
        }
        if (name === 'PolicyDecisionPoint') {
          return {
            permits: async (_who: unknown, perm: string) => perm === 'admin-system' && grantsAdmin
          };
        }
        return null;
      }
    },
    pageName: 'App Health',
    userContext,
    linkGraph: {}
  };
}

const SAMPLE_ISSUE: PageComplianceResult = {
  fileName: 'BadPage.md',
  relativePath: 'pages/BadPage.md',
  directory: 'pages',
  pageName: 'BadPage',
  uuid: '11111111-1111-4111-8111-111111111111',
  compliant: false,
  convertible: true,
  isPrivate: false,
  issues: [
    {
      code: 'filename-uuid-mismatch',
      severity: 'MEDIUM',
      issue: 'Filename/UUID mismatch',
      description: 'Filename should be 11111111-1111-4111-8111-111111111111.md'
    },
    {
      code: 'ncm-syntax',
      severity: 'MEDIUM',
      issue: 'Non-NCM / JSPWiki syntax',
      description: 'Converted JSPWiki headings'
    }
  ]
};

describe('AppHealthPlugin compliance check (#1494)', () => {
  it('hides the compliance check and Convert to NCM action from non-admins and anonymous visitors', async () => {
    const anonCtx = makeContext(ANONYMOUS_SUBJECT, [SAMPLE_ISSUE], false);
    const anonHtml = await AppHealthPlugin.execute!(anonCtx, {});
    expect(anonHtml).not.toContain('Page file compliance');
    expect(anonHtml).not.toContain('Convert to NCM');
    expect(anonCtx.asked).toEqual([]);

    const editorCtx = makeContext(REGULAR_USER, [SAMPLE_ISSUE], false);
    const editorHtml = await AppHealthPlugin.execute!(editorCtx, { checks: 'compliance' });
    expect(editorHtml).not.toContain('Page file compliance');
    expect(editorHtml).not.toContain('Convert to NCM');
    expect(editorCtx.asked).toEqual([]);
  });

  it('shows the compliance check, select-all, per-row checkboxes, Convert to NCM, and native <dialog> to admins', async () => {
    const ctx = makeContext(ADMIN_USER, [SAMPLE_ISSUE], true);
    const html = await AppHealthPlugin.execute!(ctx, { checks: 'compliance' });
    expect(ctx.asked).toEqual([ADMIN_USER]);
    expect(html).toContain('Page file compliance (1)');
    expect(html).toContain('data-compliance-select-all');
    expect(html).toContain('data-compliance-page="BadPage"');
    expect(html).toContain('data-compliance-convert');
    expect(html).toContain('Convert to NCM');
    expect(html).toContain('<dialog');
    expect(html).toContain('data-compliance-dialog');
    expect(html).toContain('Filename/UUID mismatch');
    expect(html).toContain('Non-NCM / JSPWiki syntax');
    // Zero inline event handlers (CSP, #1704, #3309).
    expect(html).not.toMatch(/\son[a-z]+=/i);
  });

  it('disables the checkbox for non-convertible files (missing/unparseable frontmatter)', async () => {
    const broken: PageComplianceResult = {
      fileName: 'Broken.md',
      relativePath: 'pages/Broken.md',
      directory: 'pages',
      pageName: 'Broken',
      compliant: false,
      convertible: false,
      isPrivate: false,
      issues: [{ code: 'missing-frontmatter', severity: 'HIGH', issue: 'Missing frontmatter', description: 'No frontmatter' }]
    };
    const ctx = makeContext(ADMIN_USER, [broken], true);
    const html = await AppHealthPlugin.execute!(ctx, { checks: 'compliance' });
    expect(html).toContain('Broken.md');
    expect(html).not.toContain('data-compliance-page="Broken"');
    expect(html).toContain('disabled');
  });

  it('includes Compliance in format=count for admins only', async () => {
    const adminHtml = await AppHealthPlugin.execute!(makeContext(ADMIN_USER, [SAMPLE_ISSUE], true), { format: 'count' });
    expect(adminHtml).toContain('Compliance: 1');

    const editorHtml = await AppHealthPlugin.execute!(makeContext(REGULAR_USER, [SAMPLE_ISSUE], false), { format: 'count' });
    expect(editorHtml).not.toContain('Compliance');
  });
});
