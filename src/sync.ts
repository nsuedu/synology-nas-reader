import { sha256 } from '@noble/hashes/sha2.js';
import { bytesToHex } from '@noble/hashes/utils.js';
import { NasConnectionError, SessionExpiredError } from './nas.ts';
import type { RemoteFile } from './nas.ts';
import { isAllowedName, isNasFolder } from './settings.ts';

export type { RemoteFile };

export interface RemoteFiles {
  list(path: string): Promise<RemoteFile[]>;
  download(path: string, expectedSize: number): Promise<ArrayBuffer>;
}

export interface LocalFiles {
  exists(path: string): boolean;
  read(path: string): Promise<ArrayBuffer | null>;
  write(path: string, contents: ArrayBuffer, mtime: number, previous: ArrayBuffer | null): Promise<void>;
}

interface Snapshot {
  size: number;
  mtime: number;
  hash: string;
}

export type SyncIndex = Map<string, Snapshot>;

export interface SyncReport {
  downloaded: number;
  unchanged: number;
  conflicts: string[];
  failed: { path: string; message: string }[];
}

export function hashBytes(data: ArrayBuffer): string {
  return bytesToHex(sha256(new Uint8Array(data)));
}

export function restoreIndex(raw: unknown): SyncIndex {
  const index: SyncIndex = new Map();
  if (!Array.isArray(raw)) return index;
  for (const row of raw) {
    if (!Array.isArray(row) || typeof row[0] !== 'string' || !row[1] || typeof row[1] !== 'object') continue;
    const [path, snapshot] = row as [string, Snapshot];
    if (Number.isSafeInteger(snapshot.size) && snapshot.size >= 0 &&
        Number.isSafeInteger(snapshot.mtime) && snapshot.mtime >= 0 &&
        typeof snapshot.hash === 'string' && /^[a-f0-9]{64}$/.test(snapshot.hash)) {
      index.set(path, { size: snapshot.size, mtime: snapshot.mtime, hash: snapshot.hash });
    }
  }
  return index;
}

function checkRunning(isActive: () => boolean): void {
  if (!isActive()) throw new Error('下载已停止。');
}

function isTerminal(error: unknown): boolean {
  return error instanceof SessionExpiredError || error instanceof NasConnectionError;
}

export async function downloadChanges(
  remote: RemoteFiles,
  local: LocalFiles,
  root: string,
  index: SyncIndex,
  configDir: string,
  isActive = () => true,
): Promise<SyncReport> {
  if (!isNasFolder(root)) throw new Error('请先选择群晖目录。');
  const report: SyncReport = { downloaded: 0, unchanged: 0, conflicts: [], failed: [] };
  const directories = [{ remotePath: root, relativePath: '' }];
  const seen = new Map<string, string>();
  const config = configDir.normalize('NFC').toLowerCase().replace(/^\/+|\/+$/g, '');

  while (directories.length) {
    checkRunning(isActive);
    const directory = directories.pop()!;
    let entries: RemoteFile[];
    try {
      entries = await remote.list(directory.remotePath);
    } catch (error) {
      if (isTerminal(error) || directory.relativePath === '') throw error;
      report.failed.push({ path: directory.relativePath, message: '无法读取目录。' });
      continue;
    }

    for (const entry of entries) {
      checkRunning(isActive);
      if (!isAllowedName(entry.name)) continue;
      const remotePath = directory.remotePath + '/' + entry.name;
      const prefix = directory.relativePath ? directory.relativePath + '/' : '';
      const relativePath = prefix + entry.name.normalize('NFC');
      const comparison = relativePath.trim().toLowerCase();
      if (comparison === config || comparison.startsWith(config + '/')) continue;
      if (seen.has(comparison)) {
        if (seen.get(comparison) !== remotePath) report.conflicts.push(relativePath);
        continue;
      }
      seen.set(comparison, remotePath);

      if (entry.kind === 'folder') {
        directories.push({ remotePath, relativePath });
        continue;
      }

      const previous = index.get(relativePath);
      try {
        if (previous?.size === entry.size && previous.mtime === entry.mtime && local.exists(relativePath)) {
          report.unchanged++;
          continue;
        }

        const bytes = await remote.download(remotePath, entry.size);
        checkRunning(isActive);
        if (bytes.byteLength !== entry.size) throw new Error('下载的大小与目录记录不同。');
        const hash = hashBytes(bytes);
        const current = await local.read(relativePath);
        const localHash = current && hashBytes(current);
        if (localHash === hash) {
          report.unchanged++;
        } else if (current && localHash !== previous?.hash) {
          report.conflicts.push(relativePath);
          continue;
        } else {
          checkRunning(isActive);
          await local.write(relativePath, bytes, entry.mtime, current);
          report.downloaded++;
        }
        index.set(relativePath, { size: entry.size, mtime: entry.mtime, hash });
      } catch (error) {
        if (isTerminal(error) || !isActive()) throw error;
        report.failed.push({ path: relativePath, message: '下载或写入失败，下次将重试。' });
      }
    }
  }
  return report;
}
