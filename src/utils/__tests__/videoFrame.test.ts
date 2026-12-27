/**
 * Tests for extractVideoFrame (#722 Slice 1).
 *
 * Generates a tiny synthetic test-pattern video at test-setup time using the
 * same ffmpeg-static binary the helper itself uses (no system ffmpeg needed,
 * no committed binary fixtures, no flakey download dependency).
 */

import { describe, test, expect, beforeAll, afterAll } from 'vitest';
import { spawn } from 'child_process';
import ffmpegPath from 'ffmpeg-static';
import fs from 'fs-extra';
import os from 'os';
import path from 'path';
import { extractVideoFrame } from '../videoFrame';
import { hasFfmpeg, noteSkip } from '../../test-support/tools';

const ffmpeg = hasFfmpeg();
noteSkip('videoFrame', ffmpeg);

let tempDir: string;
let testVideoPath: string;

beforeAll(async () => {
  if (!ffmpeg.ok) return;
  tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'videoframe-test-'));
  testVideoPath = path.join(tempDir, 'test-pattern.mp4');
  // 2-second 320x240 lavfi testsrc encoded with mpeg4 (works in every
  // ffmpeg build; libx264 isn't always shipped). ~10–30 KB depending on
  // ffmpeg version. Generated fresh per test run.
  await new Promise<void>((resolve, reject) => {
    const binary: string | null = ffmpegPath as unknown as string | null;
    if (!binary) {
      reject(new Error('ffmpeg-static binary path unavailable'));
      return;
    }
    const proc = spawn(binary, [
      '-f', 'lavfi',
      '-i', 'testsrc=duration=2:size=320x240:rate=10',
      '-c:v', 'mpeg4',
      '-loglevel', 'error',
      '-y',
      testVideoPath
    ], { stdio: ['ignore', 'pipe', 'pipe'] });
    const errChunks: Buffer[] = [];
    proc.stderr.on('data', (c: Buffer) => errChunks.push(c));
    proc.on('error', reject);
    proc.on('close', (code) => {
      if (code === 0) resolve();
      else reject(new Error(`fixture generation exited ${code}: ${Buffer.concat(errChunks).toString()}`));
    });
  });
});

afterAll(async () => {
  if (tempDir) await fs.rm(tempDir, { recursive: true, force: true });
});

describe.skipIf(!ffmpeg.ok)('extractVideoFrame (#722 Slice 1)', () => {
  test('extracts a JPEG buffer from a valid mp4 at default 1s timestamp', async () => {
    const buf = await extractVideoFrame(testVideoPath);
    expect(buf).not.toBeNull();
    expect(buf!.length).toBeGreaterThan(500);
    // JPEG SOI magic bytes: FF D8 FF
    expect(buf![0]).toBe(0xff);
    expect(buf![1]).toBe(0xd8);
    expect(buf![2]).toBe(0xff);
  });

  test('extracts at an explicit non-default timestamp', async () => {
    const buf = await extractVideoFrame(testVideoPath, 0.5);
    expect(buf).not.toBeNull();
    expect(buf![0]).toBe(0xff);
    expect(buf![1]).toBe(0xd8);
  });

  test('returns null for a non-existent file (extraction failure)', async () => {
    const buf = await extractVideoFrame(path.join(tempDir, 'does-not-exist.mp4'), 1);
    expect(buf).toBeNull();
  });

  test('returns null for a non-video file (extraction failure)', async () => {
    const notAVideo = path.join(tempDir, 'not-a-video.txt');
    await fs.writeFile(notAVideo, 'this is not a video');
    const buf = await extractVideoFrame(notAVideo, 1);
    expect(buf).toBeNull();
  });

  test('returns null for a seek past end-of-video', async () => {
    // Test video is 2 seconds; ask for frame at 99s — ffmpeg returns no output
    const buf = await extractVideoFrame(testVideoPath, 99);
    expect(buf).toBeNull();
  });
});

/**
 * DV .mov poster frames (#3109).
 *
 * DV frames are limited-range YUV. ffmpeg 7 and later refuse to encode them as
 * MJPEG ("Non full-range YUV is non-standard", exit 234) unless the frame is
 * converted to full range; the bundled ffmpeg-static 6.0 converts on its own.
 * The fix asks for "-pix_fmt yuvj420p", so the frame is full range on every
 * build.
 */
describe.skipIf(!ffmpeg.ok)('extractVideoFrame DV .mov (#3109)', () => {
  let dvDir: string;
  let dvPalPath: string;
  let dvShortPath: string;

  const binary = (): string => {
    const b: string | null = ffmpegPath as unknown as string | null;
    if (!b) throw new Error('ffmpeg-static binary path unavailable');
    return b;
  };

  const run = (args: string[]): Promise<void> =>
    new Promise((resolve, reject) => {
      const proc = spawn(binary(), args, { stdio: ['ignore', 'pipe', 'pipe'] });
      const errChunks: Buffer[] = [];
      proc.stderr.on('data', (c: Buffer) => errChunks.push(c));
      proc.on('error', reject);
      proc.on('close', (code) => {
        if (code === 0) resolve();
        else reject(new Error('ffmpeg exited ' + code + ': ' + Buffer.concat(errChunks).toString()));
      });
    });

  beforeAll(async () => {
    dvDir = await fs.mkdtemp(path.join(os.tmpdir(), 'videoframe-dv-test-'));
    dvPalPath = path.join(dvDir, 'dv-pal.mov');
    dvShortPath = path.join(dvDir, 'dv-short.mov');
    // PAL DV: 720x576, yuv420p, 2 s.
    await run([
      '-f', 'lavfi', '-i', 'testsrc=duration=2:size=720x576:rate=25',
      '-c:v', 'dvvideo', '-pix_fmt', 'yuv420p',
      '-loglevel', 'error', '-y', dvPalPath
    ]);
    // NTSC DV clip shorter than the 1 s poster seek: 720x480, yuv411p, 0.4 s.
    await run([
      '-f', 'lavfi', '-i', 'testsrc=duration=0.4:size=720x480:rate=30',
      '-c:v', 'dvvideo', '-pix_fmt', 'yuv411p',
      '-loglevel', 'error', '-y', dvShortPath
    ]);
  });

  afterAll(async () => {
    if (dvDir) await fs.rm(dvDir, { recursive: true, force: true });
  });

  const isJpeg = (buf: Buffer | null): boolean =>
    !!buf && buf.length > 500 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff;

  test('extracts a JPEG poster frame from a DV .mov', async () => {
    const buf = await extractVideoFrame(dvPalPath);
    expect(isJpeg(buf)).toBe(true);
  });

  test('falls back to the first frame for a DV clip shorter than 1 s', async () => {
    const buf = await extractVideoFrame(dvShortPath);
    expect(isJpeg(buf)).toBe(true);
  });
});
