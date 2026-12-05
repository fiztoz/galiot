import { describe, expect, spyOn, test } from 'bun:test';
import {
  deriveKEK,
  derivePasskeyKEK,
  generateDEK,
  rewrapDEK,
  generateSalt,
  wrapDEK,
  unwrapDEK,
  encrypt,
  decrypt,
  zeroBuffer,
} from './crypto';

describe('vault crypto primitives', () => {
  test('generateSalt returns 16 random bytes', () => {
    const salt = generateSalt();
    expect(salt).toBeInstanceOf(Uint8Array);
    expect(salt.length).toBe(16);
  });

  test('encrypt/decrypt round-trips with a fresh DEK', async () => {
    const dek = await generateDEK();
    const payload = await encrypt(dek, 'hunter2-s3cret');

    expect(payload.ciphertext).toBeString();
    expect(payload.iv).toBeString();
    expect(payload.ciphertext).not.toContain('hunter2');

    const plaintext = await decrypt(dek, payload);
    expect(plaintext).toBe('hunter2-s3cret');
  });

  test('credential operations omit the optional WebCrypto additionalData member', async () => {
    const dek = await generateDEK();
    const encryptCall = spyOn(crypto.subtle, 'encrypt');
    const decryptCall = spyOn(crypto.subtle, 'decrypt');
    try {
      const payload = await encrypt(dek, 'fixture');
      await decrypt(dek, payload);
      expect(encryptCall.mock.calls[0]?.[0]).not.toHaveProperty('additionalData');
      expect(decryptCall.mock.calls[0]?.[0]).not.toHaveProperty('additionalData');
      const header = new TextEncoder().encode('manifest');
      const backup = await encrypt(dek, 'fixture', header);
      await decrypt(dek, backup, header);
      expect(encryptCall.mock.calls[1]?.[0]).toHaveProperty('additionalData', header);
      expect(decryptCall.mock.calls[1]?.[0]).toHaveProperty('additionalData', header);
    } finally {
      encryptCall.mockRestore();
      decryptCall.mockRestore();
    }
  });

  test('ciphertext differs on every encryption (fresh IV)', async () => {
    const dek = await generateDEK();
    const a = await encrypt(dek, 'same input');
    const b = await encrypt(dek, 'same input');
    expect(a.iv).not.toBe(b.iv);
    expect(a.ciphertext).not.toBe(b.ciphertext);
  });

  test('decrypt fails with the wrong key', async () => {
    const dekA = await generateDEK();
    const dekB = await generateDEK();
    const payload = await encrypt(dekA, 'secret');
    await expect(decrypt(dekB, payload)).rejects.toThrow();
  });

  test('DEK wraps and unwraps with a passphrase-derived KEK', async () => {
    const salt = generateSalt();
    const kek = await deriveKEK('correct horse battery staple', salt);
    const dek = await generateDEK();

    const wrapped = await wrapDEK(kek, dek);
    const unwrapped = await unwrapDEK(kek, wrapped);

    // The session key is never exported; only the fresh DEK is, once, to wrap it.
    expect(unwrapped.extractable).toBe(false);
    expect(kek.extractable).toBe(false);
    expect(unwrapped.algorithm.name).toBe('AES-GCM');

    // The unwrapped key must decrypt what the original encrypted.
    const payload = await encrypt(dek, 'roundtrip');
    expect(await decrypt(unwrapped, payload)).toBe('roundtrip');
  });

  test('wrong passphrase cannot unwrap the DEK', async () => {
    const salt = generateSalt();
    const kek = await deriveKEK('correct-passphrase', salt);
    const wrongKek = await deriveKEK('wrong-passphrase', salt);
    const dek = await generateDEK();

    const wrapped = await wrapDEK(kek, dek);
    await expect(unwrapDEK(wrongKek, wrapped)).rejects.toThrow();
  });

  test('rewrapDEK moves a DEK to a new KEK without changing what it decrypts', async () => {
    const newKEK = () => crypto.subtle.generateKey({ name: 'AES-KW', length: 256 }, false, ['wrapKey', 'unwrapKey']);
    const kekA = await newKEK();
    const kekB = await newKEK();
    const dek = await generateDEK();
    const payload = await encrypt(dek, 'survives rewrap');
    const rewrapped = await rewrapDEK(kekA, kekB, await wrapDEK(kekA, dek));

    const unwrapped = await unwrapDEK(kekB, rewrapped);
    expect(unwrapped.extractable).toBe(false);
    expect(await decrypt(unwrapped, payload)).toBe('survives rewrap');
    await expect(unwrapDEK(kekA, rewrapped)).rejects.toThrow();
  });

  describe('derivePasskeyKEK', () => {
    const prf = (length: number, fill: number) => new Uint8Array(length).fill(fill).buffer as ArrayBuffer;

    test('the same 32-byte output derives a working KEK every time', async () => {
      const dek = await generateDEK();
      const payload = await encrypt(dek, 'passkey sealed');
      const wrapped = await wrapDEK(await derivePasskeyKEK(prf(32, 7)), dek);
      const again = await derivePasskeyKEK(prf(32, 7));
      expect(again.extractable).toBe(false);
      expect(await decrypt(await unwrapDEK(again, wrapped), payload)).toBe('passkey sealed');
    });

    test('different outputs derive KEKs that cannot unwrap each other', async () => {
      const dek = await generateDEK();
      const wrapped = await wrapDEK(await derivePasskeyKEK(prf(32, 7)), dek);
      await expect(unwrapDEK(await derivePasskeyKEK(prf(32, 8)), wrapped)).rejects.toThrow();
    });

    test('an output that is not exactly 32 bytes is refused', async () => {
      for (const length of [0, 31, 33, 64]) {
        await expect(derivePasskeyKEK(prf(length, 7))).rejects.toThrow('Invalid passkey output');
      }
    });
  });

  test('zeroBuffer wipes the memory it is given', () => {
    const buf = new Uint8Array([1, 2, 3, 4]);
    zeroBuffer(buf);
    expect([...buf]).toEqual([0, 0, 0, 0]);
  });
});
