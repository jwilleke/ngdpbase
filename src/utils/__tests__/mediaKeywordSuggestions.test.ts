/**
 * Unit tests for getMediaKeywordSuggestions (#3102).
 */
import { describe, it, expect } from 'vitest';
import { getMediaKeywordSuggestions, splitKeywordValues } from '../mediaKeywordSuggestions';
import type { KeywordSetSuggestion } from '../suggestedKeywords';

const labels = (s: KeywordSetSuggestion[]) => s.map(x => x.keywords.join('|'));

const pageSets: KeywordSetSuggestion[] = [
  { keywords: ['travel', 'beach'], source: 'Trip', score: 3 },
  { keywords: ['Family'], source: 'Reunion', score: 2 }
];

describe('splitKeywordValues', () => {
  it('splits comma-joined strings and arrays into individual keywords', () => {
    expect(splitKeywordValues('a, b,,c')).toEqual(['a', 'b', 'c']);
    expect(splitKeywordValues(['x, y', 'z'])).toEqual(['x', 'y', 'z']);
    expect(splitKeywordValues(null)).toEqual([]);
    expect(splitKeywordValues([1, 'ok'])).toEqual(['ok']);
  });
});

describe('getMediaKeywordSuggestions (#3102)', () => {
  it('puts media keywords first (most-used first), then page keywords', () => {
    const out = getMediaKeywordSuggestions({ dog: 2, garden: 5 }, pageSets);
    expect(labels(out)).toEqual(['garden', 'dog', 'travel', 'beach', 'Family']);
    expect(out.every(s => s.keywords.length === 1)).toBe(true);
  });

  it('deduplicates case-insensitively, keeping the media occurrence', () => {
    const out = getMediaKeywordSuggestions({ Beach: 1, beach: 1, DOG: 3 }, pageSets);
    expect(labels(out)).toEqual(['DOG', 'Beach', 'travel', 'Family']);
  });

  it('deduplicates repeated page keywords', () => {
    const out = getMediaKeywordSuggestions({}, [
      { keywords: ['travel'], source: 'A', score: 2 },
      { keywords: ['Travel', 'beach'], source: 'B', score: 1 }
    ]);
    expect(labels(out)).toEqual(['travel', 'beach']);
  });

  it('splits comma-joined media keys and page set entries', () => {
    const out = getMediaKeywordSuggestions({ 'dog, park': 2 }, [
      { keywords: ['travel, beach'], source: 'Trip', score: 1 }
    ]);
    expect(labels(out)).toEqual(['dog', 'park', 'travel', 'beach']);
  });

  it('works with no media keywords', () => {
    expect(labels(getMediaKeywordSuggestions({}, pageSets))).toEqual(['travel', 'beach', 'Family']);
    expect(labels(getMediaKeywordSuggestions(null, pageSets))).toEqual(['travel', 'beach', 'Family']);
  });

  it('works with no page keywords', () => {
    expect(labels(getMediaKeywordSuggestions({ dog: 1 }, []))).toEqual(['dog']);
    expect(labels(getMediaKeywordSuggestions({ dog: 1 }, undefined))).toEqual(['dog']);
  });

  it('returns [] when both are empty', () => {
    expect(getMediaKeywordSuggestions({}, [])).toEqual([]);
  });

  it('never suggests keywords already on the item', () => {
    const out = getMediaKeywordSuggestions({ dog: 4, garden: 1 }, pageSets, ['DOG', 'beach, family']);
    expect(labels(out)).toEqual(['garden', 'travel']);
  });

  it('skips lifecycle bucket keywords', () => {
    const out = getMediaKeywordSuggestions({ private: 9, draft: 8, dog: 1 }, [
      { keywords: ['published', 'travel'], source: 'A', score: 1 }
    ]);
    expect(labels(out)).toEqual(['dog', 'travel']);
  });

  it('caps media and page keywords separately so pages still appear', () => {
    const counts: Record<string, number> = {};
    for (let i = 0; i < 20; i++) counts['m' + String(i).padStart(2, '0')] = 20 - i;
    const out = getMediaKeywordSuggestions(counts, pageSets, [], { maxMedia: 3, maxPages: 2 });
    expect(labels(out)).toEqual(['m00', 'm01', 'm02', 'travel', 'beach']);
  });
});
