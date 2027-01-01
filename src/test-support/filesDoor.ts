/**
 * Every upload goes through FileManager's door (#2148): `uploadAttachment`
 * asks FileManager for the place and `put` asks the permission, has ICE vet
 * the file (#2149), then AttachmentManager stores. A test that builds a real
 * AttachmentManager over a fake engine gives that engine the door with this:
 * a real FileManager over the same engine, the AttachmentManager itself when
 * the engine does not already name one, and, when it names no ImportManager,
 * the engine's own vetting (`vetFile`) over core's cleaning shims. Nothing
 * else on the engine changes.
 */
import type AttachmentManager from '../managers/AttachmentManager.js';
import FileManager from '../managers/FileManager.js';
import { RECORD_SHIMS, VETTING_SHIMS } from '../ice/shims/index.js';
import { vetFile } from '../ice/vet.js';
import { pdfTextLimits } from '../ice/pdfText.js';
import { keepsOriginalFor, shimsForSettings, spreadsheetSettings } from '../ice/spreadsheetCleaning.js';
import type { IceUpload, RegisteredShim } from '../ice/types.js';
import type { WikiEngine } from '../types/WikiEngine.js';

const CORE_SHIMS: RegisteredShim[] = [...RECORD_SHIMS, ...VETTING_SHIMS].map(s => ({ ...s, id: `core.${s.name}`, owner: 'core' }));

/** ImportManager's vetting, as the engine runs it with every core shim switched on, the PDF text step at its shipped limits (#2767) and spreadsheets cleaned, the original not kept (#2166). */
export const coreVetting = vettingWith((_key, fallback) => fallback);

/** {@link coreVetting} with the site's settings read through `read`, for a test that sets a limit. */
export function vettingWith(read: (key: string, fallback: unknown) => unknown): { vetFile: (upload: IceUpload, ctx?: { username?: string }, run?: string) => ReturnType<typeof vetFile> } {
  return {
    vetFile: (upload: IceUpload, ctx?: { username?: string }, run?: string) => {
      const sheets = spreadsheetSettings(read);
      return vetFile(shimsForSettings(CORE_SHIMS, sheets), upload, {
        pdfText: pdfTextLimits(read),
        keepsOriginal: (shimId) => keepsOriginalFor(shimId, sheets),
        ...(ctx?.username ? { source: { user: ctx.username, ...(run ? { run } : {}) } } : {})
      });
    }
  };
}

export function withFilesDoor<T extends AttachmentManager>(attachments: T): T {
  const engine = (attachments as unknown as { engine: { getManager: (name: string) => unknown } }).engine;
  const getManager = engine.getManager.bind(engine);
  const files = new FileManager(engine as unknown as WikiEngine);
  engine.getManager = (name: string): unknown => {
    if (name === 'FileManager') return files;
    if (name === 'AttachmentManager') return getManager(name) ?? attachments;
    if (name === 'ImportManager') return getManager(name) ?? coreVetting;
    return getManager(name);
  };
  return attachments;
}
