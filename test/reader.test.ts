import assert from 'node:assert/strict';
import { test } from 'node:test';
import { SynologyClient } from '../src/nas.ts';
import type { NasRequest } from '../src/nas.ts';
import { downloadChanges } from '../src/sync.ts';
import type { LocalFiles, RemoteFiles, RemoteFile, SyncIndex } from '../src/sync.ts';
import { readSettings } from '../src/settings.ts';

const bytes = (text: string): ArrayBuffer => new TextEncoder().encode(text).buffer as ArrayBuffer;
const decode = (data: ArrayBuffer) => new TextDecoder().decode(data);

test('retains only account, address and folder when saving settings', () => {
  const input = {
    address: 'https://nas.example.test:5001', account: 'reader', folder: '/Notes',
    password: 'example', token: 'example', sid: 'example', otp: 'example',
  };
  assert.deepEqual(readSettings(input), {
    address: input.address, account: input.account, folder: input.folder,
  });
  assert.equal(readSettings({ address: 'https://user:secret@nas.example.test' }).address, '');
  assert.equal(readSettings({ address: 'https://nas.example.test/path?token=example' }).address, '');
});

test('rejects HTTP and embedded credentials before making a request', async () => {
  for (const address of ['http://nas.example.test', 'https://reader:pass@nas.example.test']) {
    await assert.rejects(SynologyClient.connect(address, 'reader', 'pass', '', async () => {
      assert.fail('must validate the address before requesting');
    }), /HTTPS/);
  }
});

test('discovers endpoints, authenticates and browses File Station without URL secrets', async () => {
  const calls: NasRequest[] = [];
  const auth = { path: 'entry.cgi', minVersion: 1, maxVersion: 7 };
  const file = { path: 'entry.cgi', minVersion: 2, maxVersion: 2 };
  const client = await SynologyClient.connect(
    'https://nas.example.test:5001/', 'trial-reader', 'mock-pass&word', '492154',
    async request => {
      calls.push(request);
      const url = new URL(request.url);
      assert.equal(url.origin, 'https://nas.example.test:5001');
      const params = new URLSearchParams(request.body);
      switch (params.get('method')) {
        case 'login':
          assert.equal(params.get('passwd'), 'mock-pass&word');
          assert.equal(params.get('otp_code'), '492154');
          assert.equal(params.get('format'), 'sid');
          return json({ sid: 'mock-session' });
        case 'list_share':
          assert.equal(params.get('_sid'), 'mock-session');
          return json({ total: 1, shares: [{ name: 'Wiki', path: '/Wiki' }] });
        case 'list':
          assert.equal(params.get('folder_path'), '/Wiki');
          return json({ total: 2, files: [
            { name: 'Notes', isdir: true },
            { name: '计划.md', isdir: false, additional: { size: '3', time: { mtime: 100 } } },
          ] });
        case 'download':
          assert.equal(params.get('path'), '["/Wiki/计划.md"]');
          assert.equal(params.get('_sid'), 'mock-session');
          return { status: 200, headers: { 'content-disposition': 'attachment' }, arrayBuffer: bytes('abc') };
        case 'logout':
          assert.equal(params.get('_sid'), 'mock-session');
          return json({});
        default:
          assert.equal(url.searchParams.get('api'), 'SYNO.API.Info');
          return json({ 'SYNO.API.Auth': auth, 'SYNO.FileStation.List': file, 'SYNO.FileStation.Download': file });
      }
    },
  );
  assert.deepEqual(await client.listShares(), [{ name: 'Wiki', path: '/Wiki' }]);
  assert.deepEqual(await client.list('/Wiki'), [
    { name: 'Notes', kind: 'folder' },
    { name: '计划.md', kind: 'file', size: 3, mtime: 100 },
  ]);
  assert.equal(decode(await client.download('/Wiki/计划.md', 3)), 'abc');
  await client.logout();
  assert.ok(calls.every(call => !/mock-pass|mock-session|492154/.test(call.url)));
  assert.ok(calls.slice(1).every(call => call.method === 'POST'));
});

test('rejects cross-host API discovery before sending credentials', async () => {
  await assert.rejects(SynologyClient.connect(
    'https://nas.example.test', 'reader', 'pass', '', async request => {
      assert.equal(request.method, 'GET');
      const bad = { path: 'https://elsewhere.example.test/api.cgi', minVersion: 1, maxVersion: 7 };
      return json({ 'SYNO.API.Auth': bad, 'SYNO.FileStation.List': bad, 'SYNO.FileStation.Download': bad });
    },
  ), /接口/);
});

test('lists paginated shares and treats a DSM JSON error as a session error', async () => {
  const api = { path: 'entry.cgi', minVersion: 1, maxVersion: 6 };
  const client = await SynologyClient.connect(
    'https://nas.example.test', 'reader', 'pass', '', async request => {
      const form = new URLSearchParams(request.body);
      if (form.get('method') === 'login') return json({ sid: 'example' });
      if (form.get('method') === 'list_share') {
        const name = form.get('offset') === '0' ? 'One' : 'Two';
        return json({ total: 2, shares: [{ name, path: '/' + name }] });
      }
      if (form.get('method') === 'download') {
        const error = JSON.stringify({ success: false, error: { code: 106 } });
        return { status: 200, headers: { 'content-type': 'application/json' }, arrayBuffer: bytes(error) };
      }
      return json({ 'SYNO.API.Auth': api, 'SYNO.FileStation.List': api, 'SYNO.FileStation.Download': api });
    },
  );
  assert.deepEqual((await client.listShares()).map(share => share.path), ['/One', '/Two']);
  await assert.rejects(client.download('/One/test.md', 50), { name: 'SessionExpiredError' });
});

function json(data: object) {
  const value = { success: true, data };
  return { status: 200, headers: {}, json: value, arrayBuffer: bytes(JSON.stringify(value)) };
}

function fixture(existing: Record<string, string> = {}) {
  const localFiles = new Map(Object.entries(existing).map(([path, data]) => [path, bytes(data)]));
  const remoteFiles = new Map<string, { mtime: number; data: ArrayBuffer }>();
  const downloads: string[] = [];
  const writes: string[] = [];
  const local: LocalFiles = {
    exists: path => localFiles.has(path),
    read: async path => localFiles.get(path) ?? null,
    write: async (path, data) => {
      writes.push(path);
      localFiles.set(path, data);
    },
  };
  const remote: RemoteFiles = {
    list: async root => {
      const children = new Map<string, RemoteFile>();
      for (const [path, file] of remoteFiles) {
        if (!path.startsWith(root + '/')) continue;
        const [name, ...rest] = path.slice(root.length + 1).split('/');
        children.set(name, rest.length ? { name, kind: 'folder' } :
          { name, kind: 'file', size: file.data.byteLength, mtime: file.mtime });
      }
      return [...children.values()];
    },
    download: async path => {
      downloads.push(path);
      const file = remoteFiles.get(path);
      if (!file) throw new Error('missing');
      return file.data;
    },
  };
  const index: SyncIndex = new Map();
  const sync = () => downloadChanges(remote, local, '/Wiki', index, '.obsidian');
  const put = (path: string, data: string | ArrayBuffer, mtime: number) =>
    remoteFiles.set('/Wiki/' + path, { mtime, data: typeof data === 'string' ? bytes(data) : data });
  return { local, remote, localFiles, remoteFiles, downloads, writes, put, sync };
}

test('downloads Markdown and binary attachments, then fetches only the changed file', async () => {
  const trial = fixture();
  trial.put('笔记/计划.md', 'hello', 100);
  const picture = new Uint8Array([0, 255, 11, 0]).buffer as ArrayBuffer;
  trial.put('_attachments/截图.png', picture, 100);
  assert.equal((await trial.sync()).downloaded, 2);
  assert.deepEqual(trial.localFiles.get('_attachments/截图.png'), picture);
  assert.equal((await trial.sync()).unchanged, 2);
  trial.put('笔记/计划.md', 'world', 101);
  assert.equal((await trial.sync()).downloaded, 1);
  assert.deepEqual(trial.downloads.sort(), ['/Wiki/_attachments/截图.png', '/Wiki/笔记/计划.md', '/Wiki/笔记/计划.md'].sort());
  assert.equal(decode(trial.localFiles.get('笔记/计划.md')!), 'world');
});

test('skips private, hidden and recycle paths, and never deletes locally when NAS deletes', async () => {
  const trial = fixture();
  trial.put('private/do-not-copy.md', 'a', 100);
  trial.put('notes/Private/do-not-copy.md', 'b', 100);
  trial.put('.obsidian/workspace.json', 'b', 100);
  trial.put('#recycle/old.md', 'b', 100);
  trial.put('notes/read.md', 'ok', 100);
  await trial.sync();
  assert.deepEqual(trial.downloads, ['/Wiki/notes/read.md']);
  trial.remoteFiles.delete('/Wiki/notes/read.md');
  await trial.sync();
  assert.ok(trial.localFiles.has('notes/read.md'));
});

test('preserves existing or edited local files and retries failed files on the next run', async () => {
  const trial = fixture({ 'collision.md': 'local' });
  trial.put('collision.md', 'remote', 100);
  trial.put('tracked.md', 'original', 100);
  let report = await trial.sync();
  assert.deepEqual(report.conflicts, ['collision.md']);
  trial.localFiles.set('tracked.md', bytes('edited on phone'));
  trial.put('tracked.md', 'edited on NAS', 101);
  trial.put('retry.md', 'retry', 101);
  const download = trial.remote.download;
  trial.remote.download = (path, size) => path.endsWith('/retry.md')
    ? Promise.reject(new Error('network stopped'))
    : download(path, size);
  report = await trial.sync();
  assert.equal(report.failed.length, 1);
  assert.ok(report.conflicts.includes('tracked.md'));
  assert.equal(decode(trial.localFiles.get('tracked.md')!), 'edited on phone');
  trial.remote.download = download;
  assert.equal((await trial.sync()).downloaded, 1);
});

test('does not overwrite a file edited while the transfer was in flight', async () => {
  const trial = fixture();
  trial.put('note.md', 'original', 100);
  await trial.sync();
  trial.put('note.md', 'changed on server', 101);
  const download = trial.remote.download;
  trial.remote.download = async (path, size) => {
    trial.localFiles.set('note.md', bytes('edited while downloading'));
    return download(path, size);
  };
  assert.deepEqual((await trial.sync()).conflicts, ['note.md']);
  assert.equal(decode(trial.localFiles.get('note.md')!), 'edited while downloading');
});
