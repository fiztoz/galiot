import { describe, expect, test } from 'bun:test';
import { PGlite } from '@electric-sql/pglite';
import { pg_trgm } from '@electric-sql/pglite/contrib/pg_trgm';
import { runMigrations, SCHEMA_VERSION } from './migrations';
import {
  assertSchemaVersion, BuildMismatchError, DB_ELECTION_ID, isStorageConflictError, schemaVersionMatches,
} from './client';

describe('schema handshake', () => {
  test('matches only the exact version this build writes', () => {
    expect(schemaVersionMatches(String(SCHEMA_VERSION))).toBe(true);
    expect(schemaVersionMatches(String(SCHEMA_VERSION - 1))).toBe(false);
    expect(schemaVersionMatches(String(SCHEMA_VERSION + 1))).toBe(false);
    expect(schemaVersionMatches(null)).toBe(false);
    expect(schemaVersionMatches(undefined)).toBe(false);
    expect(schemaVersionMatches('not a number')).toBe(false);
  });

  test('reads the stored version after migrations and reports older, newer and missing rows', async () => {
    const db = await PGlite.create(undefined, { extensions: { pg_trgm } });
    try {
      await runMigrations(db);
      await expect(assertSchemaVersion(db)).resolves.toBeUndefined();

      await db.exec(`UPDATE _meta SET value = '${SCHEMA_VERSION - 1}' WHERE key = 'schema_version'`);
      await expect(assertSchemaVersion(db)).rejects.toMatchObject({ name: 'BuildMismatchError', stored: String(SCHEMA_VERSION - 1) });

      await db.exec(`UPDATE _meta SET value = '${SCHEMA_VERSION + 1}' WHERE key = 'schema_version'`);
      await expect(assertSchemaVersion(db)).rejects.toBeInstanceOf(BuildMismatchError);

      await db.exec(`DELETE FROM _meta WHERE key = 'schema_version'`);
      await expect(assertSchemaVersion(db)).rejects.toMatchObject({ stored: null });
    } finally {
      await db.close();
    }
  });
});

describe('shared database leader', () => {
  test('uses one election id that does not depend on the bundled worker URL', () => {
    expect(DB_ELECTION_ID).toBe('galiot-db');
  });

  test('recognises an OPFS access-handle conflict but not other failures', () => {
    const conflict = new Error('Failed to execute createSyncAccessHandle');
    conflict.name = 'NoModificationAllowedError';
    expect(isStorageConflictError(conflict)).toBe(true);
    expect(isStorageConflictError(new Error('Another access handle is open for this file'))).toBe(true);
    expect(isStorageConflictError(new Error('The database worker did not become ready within 30 seconds.'))).toBe(false);
    expect(isStorageConflictError('QuotaExceededError')).toBe(false);
  });
});
