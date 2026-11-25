import { randomBytes } from 'node:crypto';
import { endpointSecretContext, SecretBox } from '../../src/webhooks/secret-box.js';

const key = () => randomBytes(32).toString('base64');

describe('SecretBox', () => {
  const box = new SecretBox(key());
  const ctx = endpointSecretContext('tenant-a', 'endpoint-1');

  it('opens what it sealed, and never stores the plain value', () => {
    const sealed = box.seal('whsec_abc', ctx);
    expect(SecretBox.isSealed(sealed)).toBe(true);
    expect(sealed).not.toContain('whsec_abc');
    expect(box.open(sealed, ctx)).toBe('whsec_abc');
    expect(box.seal('whsec_abc', ctx)).not.toBe(sealed); // a fresh IV every time
  });

  it('refuses a value sealed for another endpoint or tenant, under another key, or tampered with', () => {
    const sealed = box.seal('whsec_abc', ctx);
    expect(() => box.open(sealed, endpointSecretContext('tenant-a', 'endpoint-2'))).toThrow();
    expect(() => box.open(sealed, endpointSecretContext('tenant-b', 'endpoint-1'))).toThrow();
    expect(() => new SecretBox(key()).open(sealed, ctx)).toThrow();

    const [v, iv, tag, ciphertext] = sealed.split('.');
    const flipped = Buffer.from(ciphertext, 'base64url');
    flipped[0] ^= 1;
    expect(() => box.open([v, iv, tag, flipped.toString('base64url')].join('.'), ctx)).toThrow();
  });

  it('refuses a plain secret instead of using it', () => {
    expect(SecretBox.isSealed('whsec_abc')).toBe(false);
    expect(() => box.open('whsec_abc', ctx)).toThrow(/not encrypted/);
  });

  it('needs a 32-byte key', () => {
    expect(() => new SecretBox(randomBytes(16).toString('base64'))).toThrow(/32 bytes/);
  });
});
