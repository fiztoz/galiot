import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { PGlite } from '@electric-sql/pglite';
import { pg_trgm } from '@electric-sql/pglite/contrib/pg_trgm';
import { runMigrations } from '../db/migrations';
import { claimResume, parkTransfer, parseTaskControl } from './ownership';

const PROFILE_ID = '11111111-1111-4111-8111-111111111111';
const TASK_ID = 'abcdef01-2345-4678-9abc-def012345678';
const UNAVAILABLE = 'This transfer is no longer available to resume.';

const invalidControls: [string, unknown][] = [
  ['null', null],
  ['non-object input', 'pause'],
  ['array with control fields', Object.assign([], { type: 'pause', taskId: TASK_ID })],
  ['unknown type', { type: 'resume', taskId: TASK_ID }],
  ['missing type', { taskId: TASK_ID }],
  ['missing task ID', { type: 'pause' }],
  ['inherited fields', Object.assign(Object.create({ type: 'pause' }), { taskId: TASK_ID, other: true })],
  ['extra field', { type: 'cancel', taskId: TASK_ID, accessKeyId: 'placeholder' }],
  ['extra symbol field', { type: 'pause', taskId: TASK_ID, [Symbol('extra')]: true }],
  ['extra non-enumerable field', Object.defineProperty({ type: 'pause', taskId: TASK_ID }, 'extra', { value: true })],
  ['non-string task ID', { type: 'pause', taskId: 42 }],
  ['non-hex task ID', { type: 'pause', taskId: `g${TASK_ID.slice(1)}` }],
  ['UUID without hyphens', { type: 'pause', taskId: TASK_ID.replaceAll('-', '') }],
  ['UUID followed by a newline', { type: 'cancel', taskId: `${TASK_ID}\n` }],
];

describe('parseTaskControl', () => {
  test('accepts exact pause and cancel envelopes and normalizes UUID case', () => {
    expect(parseTaskControl({ type: 'pause', taskId: TASK_ID })).toEqual({ type: 'pause', taskId: TASK_ID });
    expect(parseTaskControl({ type: 'cancel', taskId: TASK_ID.toUpperCase() })).toEqual({ type: 'cancel', taskId: TASK_ID });
  });

  test.each(invalidControls)('rejects %s', (_label, envelope) => {
    expect(parseTaskControl(envelope)).toBeNull();
  });
});

type Direction = 'upload' | 'download';
type Status = 'paused' | 'queued' | 'transferring' | 'completed' | 'failed';
type TaskRow = { status: Status; owner_id: string | null; error_message: string | null };

const resumeCases: [Direction, Status, string | null][] = [
  ['download', 'paused', null],
  ['upload', 'failed', 'Retryable network error'],
  ['upload', 'failed', null],
];
const nonResumableCases: [string, Status, string | null][] = [
  ['completed', 'completed', null],
  ['canceled', 'failed', 'Canceled by user'],
  ['queued', 'queued', null],
  ['transferring', 'transferring', null],
];

describe('transfer ownership ledger', () => {
  let db: PGlite;

  beforeAll(async () => {
    db = await PGlite.create(undefined, { extensions: { pg_trgm } });
    await runMigrations(db);
    await db.query(
      `INSERT INTO profiles (id, name, protocol, endpoint, region, bucket, encrypted_credentials)
       VALUES ($1, 'test', 's3', 'https://s3.example.com', 'us-east-1', 'test', '{}')`,
      [PROFILE_ID],
    );
  });

  afterAll(async () => { await db?.close(); });

  async function seedTask(direction: Direction, status: Status, error: string | null = null, ownerId: string | null = null) {
    const id = crypto.randomUUID();
    await db.query(
      `INSERT INTO transfer_tasks (id, profile_id, direction, remote_key, file_size, status, error_message, owner_id)
       VALUES ($1, $2, $3, 'test-object', 20, $4, $5, $6)`,
      [id, PROFILE_ID, direction, status, error, ownerId],
    );
    return id;
  }

  async function taskState(id: string) {
    const { rows } = await db.query<TaskRow>(
      'SELECT status, owner_id, error_message FROM transfer_tasks WHERE id = $1', [id],
    );
    return rows[0];
  }

  test.each(resumeCases)('only one simultaneous %s resume claims a %s task (error: %j)', async (direction, status, error) => {
    const id = await seedTask(direction, status, error);
    const owners = [crypto.randomUUID(), crypto.randomUUID()];
    const results = await Promise.allSettled(owners.map(owner => claimResume<TaskRow>(db, id, PROFILE_ID, direction, owner)));
    expect(results.filter(result => result.status === 'fulfilled')).toHaveLength(1);
    results.forEach((result, i) => {
      if (result.status === 'rejected') {
        expect(result.reason).toBeInstanceOf(Error);
        expect(result.reason.message).toBe(UNAVAILABLE);
      } else {
        expect(result.value).toMatchObject({ status: 'queued', owner_id: owners[i], error_message: null });
      }
    });
    const winner = results.findIndex(result => result.status === 'fulfilled');
    const winnerId = owners[winner];
    if (!winnerId) throw new Error('No resume claim succeeded');
    expect(await taskState(id)).toEqual({ status: 'queued', owner_id: winnerId, error_message: null });
  });

  test.each(nonResumableCases)('cannot reclaim a %s task, even with no owner', async (_label, status, error) => {
    const id = await seedTask('download', status, error);
    await expect(claimResume(db, id, PROFILE_ID, 'download', crypto.randomUUID())).rejects.toThrow(UNAVAILABLE);
    expect(await taskState(id)).toEqual({ status, owner_id: null, error_message: error });
  });

  test('requires the expected profile and direction and an unowned row', async () => {
    const id = await seedTask('download', 'paused');
    const claimant = crypto.randomUUID();
    await expect(claimResume(db, id, crypto.randomUUID(), 'download', claimant)).rejects.toThrow(UNAVAILABLE);
    await expect(claimResume(db, id, PROFILE_ID, 'upload', claimant)).rejects.toThrow(UNAVAILABLE);
    expect(await taskState(id)).toEqual({ status: 'paused', owner_id: null, error_message: null });

    const owner = crypto.randomUUID();
    const ownedId = await seedTask('download', 'paused', null, owner);
    await expect(claimResume(db, ownedId, PROFILE_ID, 'download', claimant)).rejects.toThrow(UNAVAILABLE);
    expect(await taskState(ownedId)).toEqual({ status: 'paused', owner_id: owner, error_message: null });
  });

  test('only parks the current attempt and preserves task and multipart checkpoints', async () => {
    const owner = crypto.randomUUID();
    const id = await seedTask('upload', 'transferring', null, owner);
    const otherId = await seedTask('upload', 'transferring', null, owner);
    await db.query(
      `UPDATE transfer_tasks SET bytes_transferred = 10, speed_bytes_sec = 5,
        upload_id = 'multipart-id', upload_fingerprint = 'fingerprint', part_size = 10,
        target_identity = 'test-target', local_path = 'source-path' WHERE id = $1`, [id],
    );
    await db.query(
      `INSERT INTO transfer_parts (task_id, part_number, start_byte, end_byte, etag, status)
       VALUES ($1, 1, 0, 9, 'saved-etag', 'completed'), ($1, 2, 10, 19, NULL, 'pending')`, [id],
    );
    const readTask = async () => (await db.query<Record<string, unknown>>(
      `SELECT status, owner_id, speed_bytes_sec, bytes_transferred, upload_id, upload_fingerprint,
        part_size, target_identity, local_path FROM transfer_tasks WHERE id = $1`, [id],
    )).rows[0];
    const readParts = async () => (await db.query(
      'SELECT * FROM transfer_parts WHERE task_id = $1 ORDER BY part_number', [id],
    )).rows;
    const activeTask = await readTask();
    const parts = await readParts();
    expect(parts).toHaveLength(2);

    await parkTransfer(db, id, crypto.randomUUID());
    await parkTransfer(db, id, null);
    expect(await readTask()).toEqual(activeTask);

    await parkTransfer(db, id, owner);
    expect(await readTask()).toEqual({ ...activeTask, status: 'paused', owner_id: null, speed_bytes_sec: 0 });
    expect(await readParts()).toEqual(parts);
    expect(await taskState(otherId)).toEqual({ status: 'transferring', owner_id: owner, error_message: null });

    const nextOwner = crypto.randomUUID();
    await claimResume(db, id, PROFILE_ID, 'upload', nextOwner);
    await parkTransfer(db, id, owner);
    expect(await taskState(id)).toEqual({ status: 'queued', owner_id: nextOwner, error_message: null });
  });

  test('parks an ownerless queued task but leaves an ownerless completed task alone', async () => {
    const queuedId = await seedTask('download', 'queued');
    const completedId = await seedTask('download', 'completed');
    await parkTransfer(db, queuedId, null);
    await parkTransfer(db, completedId, null);
    expect(await taskState(queuedId)).toEqual({ status: 'paused', owner_id: null, error_message: null });
    expect(await taskState(completedId)).toEqual({ status: 'completed', owner_id: null, error_message: null });
  });
});
