/**
 * Vetting (#2149): the stage every file passes before it is kept as a file.
 * The engine reads its type from its bytes, not its name (#1624), then hands
 * it to its format's shim to clean (scripts in an SVG, HTML and formulas in
 * CSV cells). A file that needs cleaning is cleaned and the cleaned copy is
 * the one kept; the notes say what was removed, so the uploader can be told
 * and the upload's record can say so.
 *
 * A file whose bytes show it is a PDF also has its text layer read
 * (#2767, `pdfText.ts`), when the caller gives the limits to read it within.
 * A PDF that cannot be read is vetted all the same, with the reason.
 *
 * Which types a site takes is still `ngdpbase.attachment.allowedtypes`,
 * checked where the bytes are stored; the PDF step is only given its limits
 * when those types take a PDF (#2778). Vetting decides what a file is and
 * what is taken out of it.
 */
import path from 'node:path';
import logger from '../utils/logger.js';
import { resolveUploadMime, sniffMime } from '../utils/sniffMime.js';
import { mediaTypeByExtension } from './fileHandling.js';
import { extractPdfText, type PdfReadSource, type PdfTextLimits } from './pdfText.js';
import type { IceItem, IceUpload, IceVetResult, RegisteredShim } from './types.js';

/**
 * A file whose format's shim failed while cleaning it, and could not say it was only unable to check it: it is not
 * kept. A shim that cannot check a file says so in `warnings` (#2166) and the file is kept as it is.
 */
export class IceVetRefused extends Error {
  constructor(readonly file: string, readonly reason: string) {
    super(`"${file}" could not be checked, so it was not kept: ${reason}`);
    this.name = 'IceVetRefused';
  }
}

/**
 * The shim that cleans this file: one whose media types include the type the
 * bytes show; or, when the bytes show no type of their own (CSV, plain text),
 * one whose extensions include the file's. Its "can I read this?" must agree.
 */
export function cleanerFor(shims: readonly RegisteredShim[], name: string, mediaType: string, bytesShowType: boolean): RegisteredShim | null {
  const ext = path.extname(name).toLowerCase();
  const cleaners = shims.filter(s => s.direction !== 'out' && typeof s.clean === 'function');
  const byType = cleaners.find(s => (s.accepts.mediaTypes ?? []).includes(mediaType));
  const found = byType ?? (bytesShowType ? undefined : cleaners.find(s => (s.accepts.extensions ?? []).some(e => e.toLowerCase() === ext)));
  return found ?? null;
}

/** What a vetting call may be given besides the file. */
export interface VetOptions {
  /** The limits to read a PDF's text layer within (#2767); without them the step does not run. */
  pdfText?: PdfTextLimits | null;
  /** Who the file comes from, for the fairness of the PDF reading (#2774); without it the read is counted against nobody. */
  source?: PdfReadSource;
  /** Whether the untouched upload is handed back beside the cleaned bytes when the shim with this id cleaned the file (#2166). */
  keepsOriginal?: (shimId: string) => boolean;
}

/**
 * Vet one file (#2149). `shims` are the enabled ones. Throws
 * {@link IceVetRefused} when the cleaning shim fails: a file that could not
 * be checked is not kept.
 */
export async function vetFile(shims: readonly RegisteredShim[], upload: IceUpload, options: VetOptions = {}): Promise<IceVetResult> {
  const declared = upload.mediaType || mediaTypeByExtension(upload.name);
  const mediaType = resolveUploadMime(upload.bytes, declared);
  const shim = cleanerFor(shims, upload.name, mediaType, sniffMime(upload.bytes) !== null);
  const item: IceItem = { kind: 'file', name: upload.name, bytes: upload.bytes, mediaType };
  const textLayer = mediaType === 'application/pdf' && options.pdfText ? await pdfTextOf(upload.bytes, options.pdfText, options.source) : {};
  if (!shim?.clean || (shim.accepts.canRead && !shim.accepts.canRead(item))) {
    return { name: upload.name, bytes: upload.bytes, mediaType, removed: [], ...textLayer };
  }
  let result;
  try {
    result = await shim.clean(item);
  } catch (err) {
    throw new IceVetRefused(upload.name, err instanceof Error ? err.message : String(err));
  }
  return {
    name: upload.name,
    bytes: result.removed.length > 0 ? result.bytes : upload.bytes,
    mediaType,
    removed: result.removed,
    ...(result.warnings && result.warnings.length > 0 ? { warnings: result.warnings } : {}),
    ...(result.removed.length > 0 ? { cleanedBy: shim.id } : {}),
    ...(result.removed.length > 0 && options.keepsOriginal?.(shim.id) ? { original: upload.bytes } : {}),
    ...textLayer
  };
}

/**
 * The PDF text step (#2767) as vetting's result fields. A PDF it cannot read
 * is logged, by reason and never by name (a vault's file names are private),
 * and is kept.
 */
async function pdfTextOf(bytes: Buffer, limits: PdfTextLimits, source?: PdfReadSource): Promise<Pick<IceVetResult, 'text' | 'textSkipped'>> {
  const out = await extractPdfText(bytes, limits, undefined, source);
  if ('skipped' in out) {
    logger.warn(`📄 PDF text not taken, the file is kept without it: ${out.skipped}`);
    return { textSkipped: out.skipped };
  }
  if (out.truncated) logger.warn(`📄 PDF text cut at ${limits.maxChars} characters, the file is kept whole`);
  return { text: out };
}
