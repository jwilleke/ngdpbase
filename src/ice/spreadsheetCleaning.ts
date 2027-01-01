/**
 * The site's two settings for .xlsx and .ods uploads (#2166), read in one place
 * so the engine's vetting and anything that stands in for it read them alike.
 *
 * - `ngdpbase.import.engine.spreadsheet.clean-formulas` (default on): the
 *   spreadsheet shims replace each formula with its value before the file is
 *   kept. Off, the shims do not run: the file is stored exactly as uploaded,
 *   and nothing is said about formulas, cleaned or not checked.
 * - `ngdpbase.import.engine.spreadsheet.keep-original` (default off): when a
 *   file was cleaned, the untouched upload is kept beside the cleaned copy.
 *   It does nothing with cleaning off, which changes nothing to keep.
 */
import type { RegisteredShim } from './types.js';

/** The shims these settings govern. */
export const SPREADSHEET_SHIM_IDS: readonly string[] = ['core.xlsx', 'core.ods'];

export interface SpreadsheetSettings {
  clean: boolean;
  keepOriginal: boolean;
}

const isOff = (value: unknown): boolean => value === false || (typeof value === 'string' && value.trim().toLowerCase() === 'false');
const isOn = (value: unknown): boolean => value === true || (typeof value === 'string' && value.trim().toLowerCase() === 'true');

/** The settings, read through `read` (the configuration manager's `getProperty`, or a test's). Anything but an explicit off cleans. */
export function spreadsheetSettings(read: (key: string, fallback: unknown) => unknown): SpreadsheetSettings {
  return {
    clean: !isOff(read('ngdpbase.import.engine.spreadsheet.clean-formulas', true)),
    keepOriginal: isOn(read('ngdpbase.import.engine.spreadsheet.keep-original', false))
  };
}

/** The shims to vet a file with: the spreadsheet ones only when the site cleans formulas. */
export function shimsForSettings<T extends Pick<RegisteredShim, 'id'>>(shims: readonly T[], settings: SpreadsheetSettings): T[] {
  return settings.clean ? [...shims] : shims.filter(s => !SPREADSHEET_SHIM_IDS.includes(s.id));
}

/** Whether the untouched upload is kept when `shimId` cleaned the file. */
export function keepsOriginalFor(shimId: string, settings: SpreadsheetSettings): boolean {
  return settings.keepOriginal && SPREADSHEET_SHIM_IDS.includes(shimId);
}
