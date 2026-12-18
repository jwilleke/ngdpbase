import { describe, it, expect } from 'vitest';
import { readdirSync, readFileSync, statSync } from 'fs';
import { join } from 'path';

const SRC = join(__dirname, '..');

function sourceFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const full = join(dir, name);
    if (statSync(full).isDirectory()) return name === '__tests__' ? [] : sourceFiles(full);
    return full.endsWith('.ts') ? [full] : [];
  });
}

describe('ConfigReader type', () => {
  it('is declared once under src, in src/types', () => {
    const declaring = sourceFiles(SRC).filter((f) => /^\s*(export\s+)?type\s+ConfigReader\b/m.test(readFileSync(f, 'utf8')));
    expect(declaring.map((f) => f.slice(SRC.length + 1))).toEqual(['types/ConfigReader.ts']);
  });

  it.each(['http/egressPolicy.ts', 'utils/securityPosture.ts', 'utils/tlsConfig.ts'])(
    '%s imports it from the shared module',
    (file) => {
      expect(readFileSync(join(SRC, file), 'utf8')).toMatch(/import[^;]*\bConfigReader\b[^;]*types\/ConfigReader\.js/);
    }
  );
});
