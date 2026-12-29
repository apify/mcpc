/**
 * Unit tests for durations typed by the user (src/lib/duration.ts)
 */

import { parseDurationMillis, parseDurationSecs } from '../../../src/lib/duration.js';

describe('parseDurationMillis', () => {
  it('parses common shortforms', () => {
    expect(parseDurationMillis('30s')).toBe(30 * 1000);
    expect(parseDurationMillis('5m')).toBe(5 * 60 * 1000);
    expect(parseDurationMillis('2h')).toBe(2 * 60 * 60 * 1000);
    expect(parseDurationMillis('1d')).toBe(24 * 60 * 60 * 1000);
    expect(parseDurationMillis('1w')).toBe(7 * 24 * 60 * 60 * 1000);
  });

  it('parses long unit names', () => {
    expect(parseDurationMillis('30sec')).toBe(30 * 1000);
    expect(parseDurationMillis('5mins')).toBe(5 * 60 * 1000);
    expect(parseDurationMillis('2hrs')).toBe(2 * 60 * 60 * 1000);
    expect(parseDurationMillis('3days')).toBe(3 * 24 * 60 * 60 * 1000);
    expect(parseDurationMillis('2wks')).toBe(2 * 7 * 24 * 60 * 60 * 1000);
  });

  it('is case-insensitive and tolerant of whitespace', () => {
    expect(parseDurationMillis('30S')).toBe(30 * 1000);
    expect(parseDurationMillis('  5m  ')).toBe(5 * 60 * 1000);
  });

  it('returns null for garbage', () => {
    expect(parseDurationMillis('1y')).toBeNull(); // years not supported
    expect(parseDurationMillis('abc')).toBeNull();
    expect(parseDurationMillis('')).toBeNull();
    expect(parseDurationMillis('m5')).toBeNull(); // wrong order
    expect(parseDurationMillis('5')).toBeNull(); // missing unit
    expect(parseDurationMillis('-5m')).toBeNull(); // negative not supported
  });
});

describe('parseDurationSecs', () => {
  it('reads a plain number as seconds', () => {
    expect(parseDurationSecs('90')).toBe(90);
    expect(parseDurationSecs('1.5')).toBe(1.5);
    expect(parseDurationSecs(' 0 ')).toBe(0);
  });

  it('accepts a number with a unit', () => {
    expect(parseDurationSecs('30s')).toBe(30);
    expect(parseDurationSecs('5m')).toBe(300);
    expect(parseDurationSecs('1h')).toBe(3600);
    expect(parseDurationSecs('1d')).toBe(86400);
  });

  it('rejects everything else', () => {
    for (const input of ['', 'abc', '10abc', '-5', '1h30m', '1e3', 'Infinity']) {
      expect(parseDurationSecs(input)).toBeNull();
    }
  });
});
