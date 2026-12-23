/**
 * Audio extension / MIME pairing for the media provider (#1311, slice 1).
 *
 * The scanner indexed images and video only, so an audio file in a media
 * folder was skipped. An extension indexed without a MIME entry would index as
 * application/octet-stream, so these tests pin the extension list, the MIME
 * map and the shipped config together, as the video tests do (#1097).
 *
 * @jest-environment node
 */

import { describe, it, expect } from 'vitest';
import fs from 'fs-extra';
import path from 'path';
import { fileURLToPath } from 'url';
import { DEFAULT_MEDIA_EXTENSIONS } from '../FileSystemMediaProvider.js';
import { enabledEntries } from '../../utils/configFiles';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const providerSource = fs.readFileSync(
  path.join(__dirname, '../FileSystemMediaProvider.ts'),
  'utf8'
);

/** Expected MIME type for each audio extension the scanner indexes. */
const AUDIO_MIME: Record<string, string> = {
  mp3: 'audio/mpeg',
  m4a: 'audio/mp4',
  aac: 'audio/aac',
  ogg: 'audio/ogg',
  oga: 'audio/ogg',
  opus: 'audio/opus',
  flac: 'audio/flac',
  wav: 'audio/wav'
};

describe('audio media extensions and MIME types (#1311)', () => {
  it.each(Object.keys(AUDIO_MIME))('indexes .%s by default', ext => {
    expect(DEFAULT_MEDIA_EXTENSIONS).toContain(ext);
  });

  it.each(Object.entries(AUDIO_MIME))('types .%s as %s, not application/octet-stream', (ext, mime) => {
    const key = /^[A-Za-z_$][\w$]*$/.test(ext) ? ext : `'${ext}'`;
    expect(providerSource).toContain(`${key}: '${mime}'`);
  });

  it('enables every audio extension in the shipped config', async () => {
    const configPath = path.join(__dirname, '../../../config/app-default-config.json');
    const config = await fs.readJson(configPath);
    const enabled = enabledEntries(config['ngdpbase.media.extensions']);
    for (const ext of Object.keys(AUDIO_MIME)) {
      expect(enabled).toContain(ext);
    }
  });
});
