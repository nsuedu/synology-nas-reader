export interface ReaderSettings {
  address: string;
  account: string;
  folder: string;
}

export function normalizeAddress(input: string): string {
  let url: URL;
  try {
    url = new URL(input.trim());
  } catch {
    throw new Error('请输入完整的 DSM HTTPS 地址，例如 https://nas.example.com:5001。');
  }
  if (!/^https:\/\//i.test(input.trim()) || url.protocol !== 'https:' || url.username || url.password || url.search ||
      url.hash || url.pathname !== '/' || /[?#]/.test(input)) {
    throw new Error('请填写 DSM 的 HTTPS 主地址，地址中不能包含账号、密码、路径或查询参数。');
  }
  return url.origin;
}

export function isAllowedName(name: string): boolean {
  const folded = name.trim().toLowerCase();
  return folded.length > 0 && !folded.startsWith('.') && !/[\/\\\u0000-\u001f\u007f]/u.test(name) &&
    folded !== 'private' && folded !== '#recycle' && folded !== '@eadir';
}

export function isNasFolder(path: string): boolean {
  return path.startsWith('/') && path.slice(1).split('/').every(isAllowedName);
}

export function readSettings(data: unknown): ReaderSettings {
  const input = data && typeof data === 'object' ? data as Partial<ReaderSettings> : {};
  let address = '';
  if (typeof input.address === 'string' && input.address.trim()) {
    try {
      address = normalizeAddress(input.address);
    } catch {
      // Invalid addresses never enter the persisted configuration.
    }
  }
  return {
    address,
    account: typeof input.account === 'string' ? input.account.trim() : '',
    folder: typeof input.folder === 'string' && isNasFolder(input.folder) ? input.folder : '',
  };
}
