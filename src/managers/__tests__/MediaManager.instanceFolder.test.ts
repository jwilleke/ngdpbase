/**
 * #3038: MediaManager's default thumbnail and index paths come from the shared
 * instance-data resolver, so a site that sets only the legacy INSTANCE_DATA_FOLDER
 * (accepted with a deprecation warning) keeps them under its data folder, not ./data.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import MediaManager from '../MediaManager';
import type { WikiEngine } from '../../types/WikiEngine';

describe('MediaManager default paths (#3038)', () => {
  let tmp: string;
  const saved = { fast: process.env.FAST_STORAGE, legacy: process.env.INSTANCE_DATA_FOLDER };

  beforeEach(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ngdpbase-3038-media-'));
  });

  afterEach(() => {
    // Only the per-test temp directory, never a live data tree.
    fs.rmSync(tmp, { recursive: true, force: true });
    if (saved.fast === undefined) delete process.env.FAST_STORAGE; else process.env.FAST_STORAGE = saved.fast;
    if (saved.legacy === undefined) delete process.env.INSTANCE_DATA_FOLDER; else process.env.INSTANCE_DATA_FOLDER = saved.legacy;
  });

  /** The defaults MediaManager asked for; the paths it returns stay inside the temp folder. */
  async function defaultsAsked(): Promise<Record<string, string>> {
    const asked: Record<string, string> = {};
    const cm = {
      getProperty: (_key: string, dv: unknown) => dv,
      getResolvedDataPath: (key: string, dv: string) => {
        asked[key] = dv;
        return path.join(tmp, path.basename(dv));
      }
    };
    const engine = { getManager: (name: string) => (name === 'ConfigurationManager' ? cm : null) } as unknown as WikiEngine;
    await new MediaManager(engine).initialize();
    return asked;
  }

  test('with only INSTANCE_DATA_FOLDER set, the defaults sit under it', async () => {
    delete process.env.FAST_STORAGE;
    process.env.INSTANCE_DATA_FOLDER = '/srv/legacy-data';
    const asked = await defaultsAsked();
    expect(asked['ngdpbase.media.thumbnail.dir']).toBe(path.join('/srv/legacy-data', 'media', 'thumbs'));
    expect(asked['ngdpbase.media.index.file']).toBe(path.join('/srv/legacy-data', 'media-index.json'));
  });

  test('with FAST_STORAGE blank and INSTANCE_DATA_FOLDER set, the blank is unset', async () => {
    process.env.FAST_STORAGE = '';
    process.env.INSTANCE_DATA_FOLDER = '/srv/legacy-data';
    const asked = await defaultsAsked();
    expect(asked['ngdpbase.media.index.file']).toBe(path.join('/srv/legacy-data', 'media-index.json'));
  });

  test('FAST_STORAGE wins when both are set', async () => {
    process.env.FAST_STORAGE = '/srv/fast';
    process.env.INSTANCE_DATA_FOLDER = '/srv/legacy-data';
    const asked = await defaultsAsked();
    expect(asked['ngdpbase.media.thumbnail.dir']).toBe(path.join('/srv/fast', 'media', 'thumbs'));
  });
});
