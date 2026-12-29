/**
 * What a stored file must satisfy, wherever it is kept: not empty, within
 * `ngdpbase.attachment.maxsize`, and of a type `ngdpbase.attachment.allowedtypes`
 * lets in (none listed means any). The old attachment provider and a file kept
 * as a record (#3276) ask the same rule, so a file the old pool refuses is
 * refused as a record too.
 */
export interface UploadLimits {
  maxSize: number;
  /** MIME types or `type/*` patterns; empty allows any. */
  allowedTypes: string[];
}

/** The limits as the site's configuration states them. */
export function uploadLimitsFrom(getProperty: (key: string, fallback: unknown) => unknown): UploadLimits {
  const maxSize = Number(getProperty('ngdpbase.attachment.maxsize', 10485760));
  const allowed = getProperty('ngdpbase.attachment.allowedtypes', '');
  return {
    maxSize: Number.isFinite(maxSize) && maxSize > 0 ? maxSize : 10485760,
    allowedTypes: typeof allowed === 'string' && allowed ? allowed.split(',').map(t => t.trim()).filter(Boolean) : []
  };
}

/**
 * @param alsoAllowed types allowed beyond the site's list: only an import's kept original into its receiver's own vault (#2061)
 * @throws Error when the file is empty, too large or of a type not allowed
 */
export function assertUploadAllowed(
  file: { mimeType: string; size: number },
  limits: UploadLimits,
  alsoAllowed: readonly string[] = []
): void {
  if (!file.size || file.size === 0) throw new Error('File is empty');
  if (file.size > limits.maxSize) throw new Error(`File too large. Maximum size: ${formatSize(limits.maxSize)}`);
  if (limits.allowedTypes.length === 0) return;
  const allowed = limits.allowedTypes.some(pattern => pattern.endsWith('/*') ? file.mimeType.startsWith(pattern.slice(0, -2)) : file.mimeType === pattern)
    || alsoAllowed.includes(file.mimeType.toLowerCase());
  if (!allowed) throw new Error(`File type '${file.mimeType}' not allowed. Allowed types: ${limits.allowedTypes.join(', ')}`);
}

function formatSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(2)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}
