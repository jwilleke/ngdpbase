/** #3450: [{MyRequests}] and [{MyQueue}] render the viewer's own lists through context.formatters. */
import MyRequests from '../MyRequestsPlugin';
import MyQueue from '../MyQueuePlugin';
import { asExecuted } from '../../test-support/plugins';
import type { PluginContext } from '../types';

const id = '0b6f5d3e-1c2a-4f6b-9a7e-2d4c8e1f0a9b';
const item = (over: Record<string, unknown> = {}) => ({
  id,
  kind: 'maintenance.repair',
  subject: '<b>Unit 12B</b>',
  summary: 'Fix the tap',
  status: 'new',
  priority: 'urgent',
  escalated: true,
  filedAt: '2027-01-08T10:00:00.000Z',
  dueAt: '2027-01-12T10:00:00.000Z',
  overdue: false,
  dueSoon: true,
  ...over
});

function setup(over: Record<string, unknown> = {}, result: Record<string, unknown> = {}) {
  const listPersonal = vi.fn().mockResolvedValue({
    allowed: true,
    items: [item()],
    total: 1,
    summary: { open: 5, overdue: 3, dueSoon: 1, escalated: 1 },
    ...result
  });
  const dependsOn = vi.fn();
  const viewer = { username: 'pat', roles: ['reader'], isAuthenticated: true };
  const context = {
    engine: {
      getManager: (n: string) => (n === 'RequestManager' ? { listPersonal, getUnavailableReason: () => null } : undefined),
      logger: { error: vi.fn() }
    },
    pageName: 'Home',
    linkGraph: {},
    query: {},
    userContext: viewer,
    dependsOn,
    ...over
  } as unknown as PluginContext;
  return { context, listPersonal, dependsOn, viewer };
}

const mine = asExecuted(MyRequests);
const queue = asExecuted(MyQueue);
const run = async (p: typeof mine, c: PluginContext, params: Record<string, string> = {}): Promise<string> => String(await p.execute!(c, params));

describe('MyRequests and MyQueue plugins (#3450)', () => {
  test.each([
    ['requests', mine],
    ['queue', queue]
  ] as const)('%s reads as the viewer and declares its cache topics', async (view, plugin) => {
    const s = setup();
    const html = await run(plugin, s.context);
    expect(s.listPersonal).toHaveBeenCalledWith(s.viewer, view, expect.objectContaining({ max: 25 }));
    expect(s.dependsOn).toHaveBeenCalledWith('RequestManager');
    expect(s.dependsOn).toHaveBeenCalledWith('Clock');
    expect(html).toContain('/requests/' + id);
    expect(html).toContain('&lt;b&gt;Unit 12B&lt;/b&gt;');
    expect(html).not.toContain('<b>Unit 12B</b>');
    expect(html).not.toMatch(/\son[a-z]+\s*=/i);
  });

  test('passes every filter and ignores limit in favour of max', async () => {
    const s = setup();
    await run(queue, s.context, {
      status: 'approved,new',
      priority: 'urgent,stat',
      sla: 'overdue',
      kind: 'maintenance.repair',
      max: '3',
      limit: '99',
      sort: 'priority',
      format: 'table'
    });
    expect(s.listPersonal).toHaveBeenCalledWith(s.viewer, 'queue', {
      status: ['approved', 'new'],
      priority: ['urgent', 'stat'],
      sla: 'overdue',
      kind: ['maintenance.repair'],
      max: 3,
      sort: 'priority'
    });
    s.listPersonal.mockClear();
    const html = await run(queue, s.context, { format: 'table' });
    expect(html).toContain('<table');
    expect(html).toContain('due soon');
  });

  test('count and stats cover every match, and a stat card opens its list', async () => {
    const s = setup({}, { total: 5 });
    expect(await run(queue, s.context, { format: 'count', max: '1' })).toContain('>5<');
    expect(s.listPersonal.mock.calls[0][2]).toMatchObject({ max: 0 });
    const stats = await run(queue, s.context, { format: 'stats' });
    expect(stats).toContain('Overdue');
    expect(stats).toContain('/view/Home?myqueue=overdue');
    expect(stats).not.toContain('/requests/' + id);

    const filtered = setup({ query: { myqueue: 'overdue' } });
    const html = await run(queue, filtered.context, { format: 'stats' });
    expect(filtered.listPersonal.mock.calls[0][2]).toMatchObject({ status: ['open'], sla: 'overdue' });
    expect(html).toContain('/requests/' + id);
  });

  test('renders nothing for a signed-out visitor and safe messages for errors', async () => {
    expect(await run(mine, setup({ userContext: undefined }).context)).toBe('');
    expect(await run(mine, setup({}, { allowed: false, items: [], total: 0 }).context)).toBe('');
    const s = setup();
    expect(await run(mine, s.context, { format: '<x>' })).toContain('&lt;x&gt;');
    const bad = new Error('Unknown status');
    bad.name = 'ReviewInputError';
    s.listPersonal.mockRejectedValueOnce(bad);
    expect(await run(mine, s.context)).toBe('<p class="error">Unknown status</p>');
    s.listPersonal.mockRejectedValueOnce(new Error('database secret'));
    expect(await run(mine, s.context)).toBe('<p class="error">The requests could not be read.</p>');
  });
});
