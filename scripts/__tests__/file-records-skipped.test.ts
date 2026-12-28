/**
 * Operator scripts that walk `pages/` skip a file record and its `.bin` (#3273).
 *
 * A file is `{uuid}.file` plus `{uuid}.bin` in the page folder. A script that
 * rewrote either would corrupt a file's bytes or its front matter. Each script
 * runs as an operator runs it, over a fresh temporary data folder holding one
 * page, one record whose front matter each script would otherwise act on, and
 * the record's bytes (not valid UTF-8). Records and bytes must come out
 * byte-for-byte unchanged and never be named in the output.
 */

import { spawnSync } from 'child_process';
import { createHash } from 'crypto';
import fs from 'fs-extra';
import os from 'os';
import path from 'path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

const ROOT = path.resolve(__dirname, '..', '..');
const TSX = path.join(ROOT, 'node_modules', '.bin', 'tsx');

const UUID = '0d3f6c52-8a41-4c0e-9d77-5b1e2f3a4c60';
const RECORD = `${UUID}.file`;
const BYTES = path.join('x', `${UUID}.bin`);
const BINARY = Buffer.concat([Buffer.from('%PDF-'), Buffer.from([0x00, 0xff, 0xfe, 0x80, 0xc3, 0x28]), Buffer.from('FILE-BYTES')]);
const RECORD_TEXT = [
  '---',
  'title: Lease.pdf',
  `uuid: ${UUID}`,
  'encodingFormat: application/pdf',
  'category: user',
  'private: true',
  'user-keywords: [a, b]',
  'x-custom: kept',
  '---',
  '',
  'body the scripts would rewrite<br>[{ATTACH src=\'Lease.pdf\'}]',
  ''
].join('\n');
const PAGE_TEXT = ['---', 'title: Home', 'uuid: 5b8a3f1e-1c2d-4e6f-8a9b-0c1d2e3f4a5b', 'category: general', '---', '', 'Hello', ''].join('\n');

const sha = (p: string): string => createHash('sha256').update(fs.readFileSync(p)).digest('hex');

/** How each script is started: its name and the arguments that make it write when it can. */
const SCRIPTS: Array<{ name: string; args: (pages: string, required: string, tmp: string) => string[] }> = [
  { name: 'migrate-page-acl-to-frontmatter', args: (p, r) => ['--data', p, '--required', r] },
  { name: 'migrate-page-created', args: (p, r) => ['--apply', '--data', p, '--required', r] },
  { name: 'migrate-private-field', args: (p, r) => ['--data', p, '--required', r] },
  { name: 'migrate-user-pages-category', args: (p, r) => ['--data', p, '--required', r] },
  { name: 'migrate-vocabulary-slice1', args: (p, r) => ['--data', p, '--required', r] },
  { name: 'repair-jspwiki-frontmatter', args: (p, r) => ['--data', p, '--required', r] },
  { name: 'backfill-page-author', args: (p, _r, t) => ['--data', p, '--author', 'molly', '--report', path.join(t, 'report.md')] },
  { name: 'check-duplicate-pages', args: (p) => ['--pages-dir', p] },
  { name: 'migrate-br-to-ncm', args: (p) => [p, '--apply'] },
  { name: 'reconcile-attachment-mentions', args: (p, _r, t) => ['--pages', p, '--metadata', path.join(t, 'attachments', 'attachment-metadata.json')] }
];

describe('operator scripts skip file records and their bytes (#3273)', () => {
  let tmp: string;
  let pages: string;
  let required: string;
  let recordPath: string;
  let binPath: string;
  let vaultRecordPath: string;
  let vaultBinPath: string;

  beforeEach(async () => {
    tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'file-records-scripts-'));
    pages = path.join(tmp, 'pages');
    required = path.join(tmp, 'required-pages');
    await fs.ensureDir(required);
    await fs.outputFile(path.join(tmp, 'attachments', 'attachment-metadata.json'), '[]');
    await fs.outputFile(path.join(pages, '5b8a3f1e-1c2d-4e6f-8a9b-0c1d2e3f4a5b.md'), PAGE_TEXT);
    recordPath = path.join(pages, RECORD);
    binPath = path.join(pages, `${UUID}.bin`);
    await fs.outputFile(recordPath, RECORD_TEXT);
    await fs.outputFile(binPath, BINARY);
    const vault = path.join(pages, 'vaults', 'molly', 'photos');
    vaultRecordPath = path.join(vault, RECORD);
    vaultBinPath = path.join(vault, `${UUID}.bin`);
    await fs.outputFile(vaultRecordPath, RECORD_TEXT);
    await fs.outputFile(vaultBinPath, BINARY);
  });

  afterEach(async () => {
    await fs.remove(tmp);
  });

  for (const script of SCRIPTS) {
    it(`${script.name} leaves a record and its .bin, public and in a vault, unchanged and unnamed`, async () => {
      const before = [recordPath, binPath, vaultRecordPath, vaultBinPath].map(sha);
      const run = spawnSync(TSX, [path.join(ROOT, 'scripts', `${script.name}.ts`), ...script.args(pages, required, tmp)], {
        cwd: tmp,
        encoding: 'utf8',
        env: { ...process.env, NODE_ENV: 'test', SLOW_STORAGE: '' }
      });
      const output = `${run.stdout}\n${run.stderr}`;

      expect(run.status, output).toBe(0);
      expect([recordPath, binPath, vaultRecordPath, vaultBinPath].map(sha)).toEqual(before);
      expect(output).not.toContain(UUID);
      expect(output).not.toContain(BYTES.split(path.sep)[1]);
      expect(output).not.toContain('Lease.pdf');
    });
  }
});
