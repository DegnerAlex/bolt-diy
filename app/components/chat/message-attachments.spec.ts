import { describe, expect, it } from 'vitest';

import { decodeDataUrl } from './message-attachments';

describe('decodeDataUrl', () => {
  it('decodes a png data URL into raw bytes', () => {
    const bytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    const dataUrl = `data:image/png;base64,${Buffer.from(bytes).toString('base64')}`;

    const result = decodeDataUrl(dataUrl);

    expect(Array.from(result.bytes)).toEqual(Array.from(bytes));
    expect(result.extension).toBe('png');
  });

  it('maps jpeg to the jpg extension', () => {
    const result = decodeDataUrl('data:image/jpeg;base64,aGVsbG8=');

    expect(result.extension).toBe('jpg');
    expect(Array.from(result.bytes)).toEqual(Array.from(Buffer.from('hello')));
  });

  it('strips the +xml suffix from svg mime types', () => {
    const result = decodeDataUrl('data:image/svg+xml;base64,PHN2Zz48L3N2Zz4=');

    expect(result.extension).toBe('svg');
  });

  it('falls back to png for malformed data URLs', () => {
    const result = decodeDataUrl('data:;base64,');

    expect(result.extension).toBe('png');
    expect(result.bytes).toBeInstanceOf(Uint8Array);
    expect(result.bytes.length).toBe(0);
  });
});
