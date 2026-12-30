/**
 * Unit tests for durations typed by the user (src/lib/duration.ts)
 */

import { parseDurationSecs } from '../../../src/lib/duration.js';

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
    expect(parseDurationSecs('1w')).toBe(604800);
    expect(parseDurationSecs('1.1h')).toBe(3960);
  });

  it('accepts long unit names', () => {
    expect(parseDurationSecs('30sec')).toBe(30);
    expect(parseDurationSecs('5mins')).toBe(300);
    expect(parseDurationSecs('2hrs')).toBe(7200);
    expect(parseDurationSecs('3days')).toBe(259200);
    expect(parseDurationSecs('2wks')).toBe(1209600);
  });

  it('is case-insensitive and tolerant of whitespace', () => {
    expect(parseDurationSecs('30S')).toBe(30);
    expect(parseDurationSecs('  5 m  ')).toBe(300);
  });

  it('rejects everything else', () => {
    const inputs = ['', 'abc', '10abc', '-5', '-5m', '1h30m', '1e3', 'NaN', 'Infinity', '1y', 'm5'];
    for (const input of inputs) {
      expect(parseDurationSecs(input)).toBeNull();
    }
  });
});
