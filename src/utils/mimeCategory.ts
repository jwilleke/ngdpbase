/**
 * The file-format facet of an asset search (#720): which of image, video,
 * audio, document or other a media type belongs to. One rule for every place
 * that filters by it (the attachment provider's search and FileManager.search, #1857).
 */

import type { AssetQuery } from '../types/Asset.js';

/** True when `encodingFormat` belongs to `category`. "document" is PDF and Office: pdf, text, Word/Excel/PowerPoint, ODF. */
export function matchesMimeCategory(encodingFormat: string, category: NonNullable<AssetQuery['mimeCategory']>): boolean {
  const isImage = encodingFormat.startsWith('image/');
  const isVideo = encodingFormat.startsWith('video/');
  const isAudio = encodingFormat.startsWith('audio/');
  const isDoc = encodingFormat.includes('pdf') || encodingFormat.startsWith('text/') ||
                encodingFormat.startsWith('application/msword') || encodingFormat.startsWith('application/vnd.');
  if (category === 'image') return isImage;
  if (category === 'video') return isVideo;
  if (category === 'audio') return isAudio;
  if (category === 'document') return isDoc;
  return !isImage && !isVideo && !isAudio && !isDoc; // 'other'
}
