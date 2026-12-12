/**
 * The helpers that count the PDF readers through /proc must not throw where
 * there is no /proc (macOS), so the suites that need it can skip there.
 */
import fs from 'node:fs';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { hasProc, isRunning, readerPids } from '../procReaders';

afterEach(() => { vi.restoreAllMocks(); });

describe('the /proc helpers where there is no /proc', () => {
  test('readerPids finds none and does not throw', () => {
    vi.spyOn(fs, 'readdirSync').mockImplementation(() => { throw Object.assign(new Error('ENOENT: no such file or directory, scandir \'/proc\''), { code: 'ENOENT' }); });
    expect(readerPids(process.pid)).toEqual([]);
  });

  test('hasProc says there is none', () => {
    vi.spyOn(fs, 'existsSync').mockReturnValue(false);
    expect(hasProc()).toBe(false);
  });

  test('isRunning says no', () => {
    vi.spyOn(fs, 'readFileSync').mockImplementation(() => { throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' }); });
    expect(isRunning(process.pid)).toBe(false);
  });
});
