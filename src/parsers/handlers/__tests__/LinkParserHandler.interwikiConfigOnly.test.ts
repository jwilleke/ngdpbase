/**
 * LinkParserHandler takes InterWiki sites only from ConfigurationManager (#1190).
 * It used to fall back to opening config/interwiki.json from disk.
 *
 * @jest-environment node
 */

const fsCalls = vi.hoisted(() => ({ pathExists: vi.fn(), readJson: vi.fn() }));

vi.mock('fs-extra', () => {
  const api = {
    pathExists: fsCalls.pathExists.mockResolvedValue(true),
    readJson: fsCalls.readJson.mockResolvedValue({ interwiki: { FromFile: { url: 'https://file.example.org/%s' } } })
  };
  return { ...api, default: api };
});

import LinkParserHandler from '../LinkParserHandler';

async function boot(configProps: Record<string, unknown>): Promise<LinkParserHandler> {
  const configManager = { getProperty: vi.fn((key: string, dv: unknown) => (key in configProps ? configProps[key] : dv)) };
  const pageManager = { getAllPages: vi.fn().mockResolvedValue([]) };
  const engine = {
    getManager: vi.fn((name: string) => (name === 'PageManager' ? pageManager : name === 'ConfigurationManager' ? configManager : null))
  };
  const handler = new LinkParserHandler();
  await (handler as unknown as { onInitialize: (c: unknown) => Promise<void> }).onInitialize({ engine });
  return handler;
}

describe('LinkParserHandler: InterWiki sites only from ConfigurationManager (#1190)', () => {
  beforeEach(() => {
    fsCalls.pathExists.mockClear();
    fsCalls.readJson.mockClear();
  });

  test('with no sites in the configuration it opens no file', async () => {
    await boot({});
    expect(fsCalls.pathExists).not.toHaveBeenCalled();
    expect(fsCalls.readJson).not.toHaveBeenCalled();
  });

  test('with no sites in the configuration the built-in sites load, not a file', async () => {
    const handler = await boot({});
    const out = await handler.process('[Linux|Wikipedia:Linux]', { pageName: 'P', engine: null } as never);
    expect(out).toContain('wikipedia.org');
    expect(out).not.toContain('file.example.org');
  });
});
