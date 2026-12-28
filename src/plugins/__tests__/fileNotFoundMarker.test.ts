/**
 * #1854: a bracket link, `[{Image}]` and `[{ATTACH}]` show one marker, in one
 * wording, for a file that cannot be found.
 */
import ImagePluginModule from '../ImagePlugin';
import AttachPluginModule from '../AttachPlugin';
import LinkParserHandler from '../../parsers/handlers/LinkParserHandler';
import { asExecuted } from '../../test-support/plugins';
import type { SimplePlugin } from '../types';

vi.mock('fs-extra', () => ({
  default: { pathExists: vi.fn().mockResolvedValue(false), readJson: vi.fn().mockResolvedValue({}) },
  pathExists: vi.fn().mockResolvedValue(false),
  readJson: vi.fn().mockResolvedValue({})
}));

const ImagePlugin = asExecuted(ImagePluginModule) as unknown as SimplePlugin;
const AttachPlugin = asExecuted(AttachPluginModule) as unknown as SimplePlugin;

const managers: Record<string, unknown> = {
  AttachmentManager: { resolveAttachmentSrc: vi.fn().mockResolvedValue(null) },
  PageManager: { getAllPages: vi.fn().mockResolvedValue(['Home']) },
  ConfigurationManager: { getProperty: vi.fn((_k: string, dv: unknown) => dv) },
  FileManager: { list: vi.fn().mockResolvedValue([]) }
};
const engine = { getManager: vi.fn((n: string) => managers[n] ?? null) };
const context = { pageName: 'Home', linkGraph: {}, userContext: { username: 'molly', roles: [], isAuthenticated: true }, engine };

async function linkMarker(name: string): Promise<string> {
  const handler = new LinkParserHandler();
  await (handler as unknown as { onInitialize: (c: unknown) => Promise<void> }).onInitialize({ engine });
  return handler.process(`[${name}]`, { wikiContext: { pageName: 'Home', userContext: null } } as never);
}

describe('one not-found marker for links, images and embeds (#1854)', () => {
  test.each(['Scan.jpg', 'R&D <draft>.png'])('%s reads the same from all three', async (name) => {
    const image = await ImagePlugin.execute(context as never, { src: name });
    const attach = await AttachPlugin.execute(context as never, { src: name });
    const link = await linkMarker(name);
    expect(image).toContain('class="error file-not-found"');
    expect(attach).toBe(image);
    expect(link).toBe(image);
  });
});
