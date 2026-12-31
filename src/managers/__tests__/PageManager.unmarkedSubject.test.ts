/**
 * #3116 — a plain subject literal handed straight to `PageManager.savePage`
 * is refused, and a subject core made still saves.
 *
 * The real PageManager and the real PolicyDecisionPoint over the shipped
 * policies; only the provider is a stand-in, so a refusal here is the write
 * door's, not a stub's. Nothing reaches the provider for the literal.
 */
vi.unmock('../PageManager');

import fs from 'fs-extra';
import path from 'path';
import PageManager from '../PageManager';
import { UnmarkedSubjectError } from '../../context/coreMint';
import { actor } from '../../test-support/actors';
import { pdpOver } from '../../test-support/policyDecisionPoint';
import { ALLOWING_PIP } from '../../__tests__/__fixtures__/pageWriteDoor';

const shipped = fs.readJsonSync(path.join(__dirname, '../../../config/app-default-config.json')) as Record<string, unknown>;

describe('savePage refuses a subject literal (#3116)', () => {
  let manager: PageManager;
  let provider: { getPage: ReturnType<typeof vi.fn>; getPageMetadata: ReturnType<typeof vi.fn>; savePage: ReturnType<typeof vi.fn> };

  beforeEach(async () => {
    const pdp = await pdpOver(shipped);
    provider = {
      getPage: vi.fn(async () => null),
      getPageMetadata: vi.fn(async () => null),
      savePage: vi.fn(async (name: string) => ({ name, uuid: 'uuid-1' }))
    };
    const engine = {
      getManager: vi.fn((name: string) => (name === 'PolicyDecisionPoint' ? pdp : name === 'PolicyInformationPoint' ? ALLOWING_PIP : null))
    };
    manager = new PageManager(engine);
    manager.__setProviderForTest(provider);
  });

  test('a literal { username, isAuthenticated } is refused and nothing is written', async () => {
    const literal = { username: 'alice', roles: ['admin'], isAuthenticated: true };
    await expect(manager.savePage('Literal Page', 'body', { title: 'Literal Page' }, literal)).rejects.toThrow(UnmarkedSubjectError);
    expect(provider.savePage).not.toHaveBeenCalled();
  });

  test('a subject core made saves', async () => {
    await manager.savePage('Marked Page', 'body', { title: 'Marked Page' }, actor('alice', ['admin']));
    expect(provider.savePage).toHaveBeenCalledTimes(1);
  });
});
