import { describe, expect, test } from 'bun:test';
import type { VaultLockReason } from './protocol';
import { VaultManager } from './vault';

describe('VaultManager', () => {
  test('create returns sealed material and an unlocked session', async () => {
    const { vault, sealed } = await VaultManager.create('passphrase-one');

    expect(vault.isUnlocked()).toBe(true);
    expect(sealed.salt).toBeString();
    expect(sealed.wrappedDek).toBeString();

    // Sealed material must not contain the passphrase.
    expect(sealed.salt).not.toContain('passphrase-one');
    expect(sealed.wrappedDek).not.toContain('passphrase-one');
  });

  test('unlock round-trips the DEK with the correct passphrase', async () => {
    const { sealed } = await VaultManager.create('passphrase-two');
    const vault = await VaultManager.unlock('passphrase-two', sealed);
    expect(vault.isUnlocked()).toBe(true);
  });

  test('unlock rejects the wrong passphrase', async () => {
    const { sealed } = await VaultManager.create('passphrase-three');
    await expect(VaultManager.unlock('not-the-passphrase', sealed)).rejects.toThrow(
      'Invalid passphrase',
    );
  });

  test('verify validates without producing a session', async () => {
    const { sealed } = await VaultManager.create('passphrase-four');
    expect(await VaultManager.verify('passphrase-four', sealed)).toBe(true);
    expect(await VaultManager.verify('nope', sealed)).toBe(false);
  });

  test('credentials encrypt/decrypt round-trip only while unlocked', async () => {
    const { vault, sealed } = await VaultManager.create('passphrase-five');
    const creds = { accessKeyId: 'AKIAEXAMPLE', secretAccessKey: 'super-secret-value' };

    const payload = await vault.encryptCredentials(creds);
    expect(JSON.stringify(payload)).not.toContain('super-secret-value');
    expect(await vault.decryptCredentials(payload)).toEqual(creds);

    vault.lock();
    expect(vault.isUnlocked()).toBe(false);
    await expect(vault.decryptCredentials(payload)).rejects.toThrow('Vault is locked');

    // A re-unlocked session can still read the ciphertext (same DEK).
    const reopened = await VaultManager.unlock('passphrase-five', sealed);
    expect(await reopened.decryptCredentials(payload)).toEqual(creds);
  });

  test('history URLs are encrypted, row-bound and unavailable while locked', async () => {
    const { vault } = await VaultManager.create('passphrase-links');
    const id = '11111111-1111-4111-8111-111111111111';
    const url = 'https://bucket.example.com/item?X-Amz-Signature=bearer-secret';

    const payload = await vault.encryptLinkUrl(id, url);
    expect(JSON.stringify(payload)).not.toContain('bearer-secret');
    expect(await vault.decryptLinkUrl(id, payload)).toBe(url);
    await expect(vault.decryptLinkUrl('22222222-2222-4222-8222-222222222222', payload)).rejects.toThrow();

    vault.lock();
    await expect(vault.decryptLinkUrl(id, payload)).rejects.toThrow('Vault is locked');
  });

  test('lock is idempotent and notifies once per unlock cycle', async () => {
    let lockEvents = 0;
    const { vault } = await VaultManager.create('passphrase-six', () => {
      lockEvents += 1;
    });

    vault.lock();
    vault.lock();
    expect(lockEvents).toBe(1);
  });

  test('lock reports manual by default and inactivity when passed', async () => {
    const createReasons: VaultLockReason[] = [];
    const { vault, sealed } = await VaultManager.create('passphrase-seven', (reason) => {
      createReasons.push(reason);
    });
    vault.lock();
    vault.lock('inactivity');
    expect(createReasons).toEqual(['manual']);

    const unlockReasons: VaultLockReason[] = [];
    const reopened = await VaultManager.unlock('passphrase-seven', sealed, (reason) => {
      unlockReasons.push(reason);
    });
    reopened.lock('inactivity');
    reopened.lock();
    expect(unlockReasons).toEqual(['inactivity']);
  });
});
