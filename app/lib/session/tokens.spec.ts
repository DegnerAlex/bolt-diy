import { describe, expect, it } from 'vitest';
import { generateChatToken, isValidChatToken, isValidSessionPath } from './tokens';

describe('session paths', () => {
  it('accepts base58 tokens of 32–128 characters', () => {
    expect(isValidChatToken('a'.repeat(64))).toBe(true);
    expect(isValidChatToken(generateChatToken())).toBe(true);
    expect(isValidChatToken('A'.repeat(64))).toBe(false); // base58 excludes I, O, l
    expect(isValidChatToken('a'.repeat(31))).toBe(false);
    expect(isValidChatToken('a'.repeat(129))).toBe(false);
    expect(isValidChatToken('a'.repeat(32) + '/')).toBe(false);
    expect(isValidChatToken(undefined)).toBe(false);
  });

  it('generates unique 64-character tokens', () => {
    const tokens = new Set(Array.from({ length: 100 }, () => generateChatToken()));

    expect(tokens.size).toBe(100);
    expect([...tokens].every((token) => token.length === 64)).toBe(true);
  });

  it('accepts only absolute workdir paths without traversal', () => {
    expect(isValidSessionPath('/home/project/src/a.ts')).toBe(true);
    expect(isValidSessionPath('/home/project')).toBe(true);
    expect(isValidSessionPath('src/a.ts')).toBe(false);
    expect(isValidSessionPath('/home/project/../etc/passwd')).toBe(false);
    expect(isValidSessionPath('/')).toBe(false);
    expect(isValidSessionPath(undefined)).toBe(false);
  });
});
