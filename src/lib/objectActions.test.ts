import { expect, test } from 'bun:test';
import type { ObjectRow } from '../db/client';
import type { ShareTarget } from '../s3/links';
import { folderActions, objectActions, type MenuAction, type ObjectActionContext } from './objectActions';

const row = (key: string, is_dir = false) =>
  ({ profile_id: 'p1', bucket: 'archive', key, filename: key, is_dir, size: 1 }) as ObjectRow;
const file = row('report.pdf');
const folder = row('docs/', true);

function context(overrides: Partial<ObjectActionContext> = {}) {
  const calls: unknown[][] = [];
  const record = (name: string) => (...args: unknown[]) => { calls.push([name, ...args]); };
  const value: ObjectActionContext = {
    busyAction: null, shareTarget: { profile_id: 'p1', bucket: 'archive' } as ShareTarget,
    folderLink: ({ key }) => `#/folder/${key}`,
    open: record('open'), share: record('share'), details: record('details'), download: record('download'),
    copyTo: record('copyTo'), copyUri: record('copyUri'), exactSize: record('exactSize'),
    requestDelete: record('requestDelete'), ...overrides,
  };
  return { value, calls };
}

/** Labels in order, with a bar where the menu draws its line. */
const shape = (items: MenuAction[]) => items.map((item, index) =>
  `${index > 0 && items[index - 1]!.group !== item.group ? '| ' : ''}${item.label}`).join(' ');
const off = (items: MenuAction[]) => items.filter(item => item.disabled).map(item => item.label);

test('each kind of target has its own entries', () => {
  const { value } = context();
  expect(shape(objectActions([file], value))).toBe('Open Share Details | Download Copy to Copy URI | Delete…');
  expect(shape(objectActions([folder], value))).toBe('Open Open in new tab | Download Copy to Copy URI Exact size | Delete…');
  expect(shape(objectActions([file, folder], value))).toBe('Download Copy URI | Delete…');
  const noop = () => {};
  expect(shape(folderActions({ loading: false, uploadFiles: noop, uploadFolder: noop, newFolder: noop, refresh: noop })))
    .toBe('Upload files Upload folder New folder | Refresh');
});

test('a running delete or size scan switches the same entries off, and leaves them in place', () => {
  for (const busyAction of ['delete', 'stats'] as const) {
    const { value } = context({ busyAction });
    const items = objectActions([folder], value);
    expect(off(items)).toEqual(['Download', 'Copy URI', 'Exact size', 'Delete…']);
    expect(items.filter(item => item.busy).map(item => item.id)).toEqual([busyAction === 'stats' ? 'exact-size' : 'delete']);
    expect(shape(items)).toBe(shape(objectActions([folder], context().value)));
  }
});

test('Share is off without a target for this connection and bucket', () => {
  for (const shareTarget of [undefined, { profile_id: 'p1', bucket: 'other-bucket' }, { profile_id: 'p2', bucket: 'archive' }]) {
    const { value, calls } = context({ shareTarget: shareTarget as ShareTarget | undefined });
    const items = objectActions([file], value);
    expect(off(items)).toEqual(['Share']);
    items.find(item => item.id === 'share')!.run!();
    expect(calls).toEqual([]);
  }
});

test('every entry acts on the rows it was made for', () => {
  const { value, calls } = context();
  for (const item of objectActions([file], value)) item.run?.();
  expect(calls).toEqual([
    ['open', file], ['share', file, value.shareTarget], ['details', file], ['download', [file]], ['copyTo', file],
    ['copyUri', [file]], ['requestDelete', [file]],
  ]);
  calls.length = 0;
  const items = objectActions([folder], value);
  for (const item of items) item.run?.();
  expect(calls.map(([name]) => name)).toEqual(['open', 'download', 'copyTo', 'copyUri', 'exactSize', 'requestDelete']);
  expect(items.find(item => item.id === 'open-tab')!.href).toBe('#/folder/docs/');
});

test('nothing can be deleted or copied when the selected rows are gone', () => {
  expect(off(objectActions([], context().value))).toEqual(['Copy URI', 'Delete…']);
});
