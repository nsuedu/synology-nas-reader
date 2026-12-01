import { isAllowedName, isNasFolder, normalizeAddress } from './settings.ts';

export interface NasRequest {
  url: string;
  method: 'GET' | 'POST';
  contentType?: string;
  body?: string;
}

export interface NasResponse {
  status: number;
  headers: Record<string, string>;
  arrayBuffer: ArrayBuffer;
  json?: unknown;
}

type Transport = (request: NasRequest) => Promise<NasResponse>;
type Data = Record<string, unknown>;

export type RemoteFile =
  | { name: string; kind: 'folder' }
  | { name: string; kind: 'file'; size: number; mtime: number };

type Endpoint = { api: string; path: string; version: number };

const AUTH = 'SYNO.API.Auth';
const LIST = 'SYNO.FileStation.List';
const DOWNLOAD = 'SYNO.FileStation.Download';

export class SessionExpiredError extends Error {
  constructor() {
    super('群晖会话已失效，请重新测试连接。');
    this.name = 'SessionExpiredError';
  }
}

export class NasConnectionError extends Error {
  constructor() {
    super('无法连接 DSM，请检查网络、HTTPS 证书和 NAS 地址。');
    this.name = 'NasConnectionError';
  }
}

function asData(value: unknown): Data | undefined {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Data : undefined;
}

function toNonNegativeInteger(value: unknown): number | undefined {
  if (typeof value !== 'number' && !(typeof value === 'string' && /^\d+$/.test(value))) {
    return undefined;
  }
  const number = Number(value);
  return Number.isSafeInteger(number) && number >= 0 ? number : undefined;
}

function apiError(code: unknown, loggingIn: boolean): Error {
  const number = toNonNegativeInteger(code);
  if (!loggingIn && (number === 106 || number === 107 || number === 119)) return new SessionExpiredError();
  if (loggingIn && (number === 403 || number === 404)) {
    return new Error('群晖要求验证码，或验证码不正确。请用最新的动态验证码重试。');
  }
  if (loggingIn && number === 400) return new Error('群晖账号或密码不正确。');
  if (number === 105 || number === 402 || number === 407) {
    return new Error('群晖拒绝访问，请核对账号的 File Station 和目录权限。');
  }
  return new Error(number === undefined ? '群晖返回了无法识别的错误。' : `群晖接口返回错误 ${number}。`);
}

function responseJson(response: NasResponse): unknown {
  if (response.json !== undefined) return response.json;
  try {
    return JSON.parse(new TextDecoder().decode(response.arrayBuffer));
  } catch {
    return undefined;
  }
}

function unwrap(value: unknown, loggingIn = false): Data {
  const envelope = asData(value);
  if (envelope?.success === false) throw apiError(asData(envelope.error)?.code, loggingIn);
  if (envelope?.success !== true) {
    throw new Error('群晖接口未返回预期数据，请核对地址是否直接指向 DSM。');
  }
  return asData(envelope.data) ?? {};
}

function apiEndpoint(info: Data, api: string, requestedVersion: number): Endpoint {
  const descriptor = asData(info[api]);
  const min = toNonNegativeInteger(descriptor?.minVersion);
  const max = toNonNegativeInteger(descriptor?.maxVersion);
  const path = descriptor?.path;
  // The NAS advertises CGI paths relative to /webapi, never a URL or a new origin.
  if (typeof path !== 'string' || !/^(?:[\w-]+\/)*[\w-]+\.cgi$/u.test(path) ||
      min === undefined || max === undefined || Math.min(requestedVersion, max) < min ||
      (api !== AUTH && max < requestedVersion)) {
    throw new Error('找不到兼容的群晖 File Station 接口，请核对 DSM 地址和版本。');
  }
  return { api, path, version: Math.min(max, requestedVersion) };
}

async function send(transport: Transport, request: NasRequest): Promise<NasResponse> {
  let response: NasResponse;
  try {
    response = await transport(request);
  } catch {
    throw new NasConnectionError();
  }
  if (response.status >= 300 && response.status < 400) {
    throw new Error('DSM 接口返回了重定向，请使用可以直接访问 File Station 的 HTTPS 地址。');
  }
  if (response.status < 200 || response.status >= 300) {
    throw new Error(`DSM 请求失败（HTTP ${response.status}）。`);
  }
  return response;
}

function post(transport: Transport, origin: string, endpoint: Endpoint, method: string, params: Record<string, string>) {
  return send(transport, {
    url: new URL('/webapi/' + endpoint.path, origin).href,
    method: 'POST',
    contentType: 'application/x-www-form-urlencoded',
    body: new URLSearchParams({
      api: endpoint.api, version: String(endpoint.version), method, ...params,
    }).toString(),
  });
}

interface Connection {
  origin: string;
  transport: Transport;
  auth: Endpoint;
  listing: Endpoint;
  downloading: Endpoint;
}

export class SynologyClient {
  private readonly connection: Connection;
  private sid: string;

  private constructor(connection: Connection, sid: string) {
    this.connection = connection;
    this.sid = sid;
  }

  static async connect(address: string, account: string, password: string, otp: string, transport: Transport) {
    const origin = normalizeAddress(address);
    if (!account || !password) throw new Error('请填写群晖账号和密码。');

    const discovery = new URL('/webapi/query.cgi', origin);
    discovery.search = new URLSearchParams({
      api: 'SYNO.API.Info', version: '1', method: 'query',
      query: [AUTH, LIST, DOWNLOAD].join(','),
    }).toString();
    const info = unwrap(responseJson(await send(transport, { url: discovery.href, method: 'GET' })));
    const auth = apiEndpoint(info, AUTH, 6);
    const listing = apiEndpoint(info, LIST, 2);
    const downloading = apiEndpoint(info, DOWNLOAD, 2);

    const params: Record<string, string> = { account, passwd: password, session: 'FileStation', format: 'sid' };
    if (otp) params.otp_code = otp;
    const data = unwrap(responseJson(await post(transport, origin, auth, 'login', params)), true);
    if (typeof data.sid !== 'string' || !data.sid) throw new Error('群晖未返回有效会话。');
    return new SynologyClient({ origin, transport, auth, listing, downloading }, data.sid);
  }

  private request(endpoint: Endpoint, method: string, params: Record<string, string>) {
    if (!this.sid) throw new SessionExpiredError();
    return post(this.connection.transport, this.connection.origin, endpoint, method, { ...params, _sid: this.sid });
  }

  async logout(): Promise<void> {
    const sid = this.sid;
    this.sid = '';
    if (sid) {
      await post(this.connection.transport, this.connection.origin, this.connection.auth, 'logout', { session: 'FileStation', _sid: sid });
    }
  }

  private async pages(method: string, key: 'files' | 'shares', params: Record<string, string>): Promise<Data[]> {
    const rows: Data[] = [];
    let offset = 0;
    let total: number;
    do {
      const response = await this.request(this.connection.listing, method, { ...params, offset: String(offset), limit: '500' });
      const data = unwrap(responseJson(response));
      const page = data[key];
      const count = toNonNegativeInteger(data.total);
      if (!Array.isArray(page) || count === undefined || (page.length === 0 && offset < count)) {
        throw new Error('群晖返回的目录列表不完整，请重试。');
      }
      for (const item of page) {
        const entry = asData(item);
        if (entry) rows.push(entry);
      }
      total = count;
      offset += page.length;
    } while (offset < total);
    return rows;
  }

  async listShares(): Promise<{ name: string; path: string }[]> {
    const rows = await this.pages('list_share', 'shares', {});
    const shares: { name: string; path: string }[] = [];
    for (const entry of rows) {
      if (typeof entry.path === 'string' && isNasFolder(entry.path)) {
        const name = typeof entry.name === 'string' && isAllowedName(entry.name)
          ? entry.name : entry.path.slice(entry.path.lastIndexOf('/') + 1);
        shares.push({ name, path: entry.path });
      }
    }
    return shares;
  }

  async list(path: string): Promise<RemoteFile[]> {
    if (!isNasFolder(path)) throw new Error('请选择有效的群晖目录。');
    const rows = await this.pages('list', 'files', { folder_path: path, additional: '["size","time"]' });
    const results: RemoteFile[] = [];
    for (const entry of rows) {
      if (typeof entry.name !== 'string' || !isAllowedName(entry.name)) continue;
      if (entry.isdir === true) {
        results.push({ name: entry.name, kind: 'folder' });
        continue;
      }
      const additional = asData(entry.additional);
      const size = toNonNegativeInteger(additional?.size);
      const mtime = toNonNegativeInteger(asData(additional?.time)?.mtime);
      if (entry.isdir !== false || size === undefined || mtime === undefined) {
        throw new Error('群晖未返回完整的文件大小或修改时间，请重试。');
      }
      results.push({ name: entry.name, kind: 'file', size, mtime });
    }
    return results;
  }

  async download(path: string, expectedSize: number): Promise<ArrayBuffer> {
    if (!isNasFolder(path)) throw new Error('文件路径无效。');
    const response = await this.request(this.connection.downloading, 'download', { path: JSON.stringify([path]), mode: 'download' });
    const header = (name: string) =>
      Object.entries(response.headers).find(([key]) => key.toLowerCase() === name)?.[1] ?? '';
    const disposition = header('content-disposition');
    const contentType = header('content-type').toLowerCase();
    if (!/^attachment\b/i.test(disposition)) {
      if (response.arrayBuffer.byteLength <= 65536 &&
          (contentType.includes('json') || response.arrayBuffer.byteLength !== expectedSize)) {
        const value = asData(responseJson(response));
        if (value?.success === false) throw apiError(asData(value.error)?.code, false);
      }
      if (contentType.includes('text/html') || contentType.includes('json')) {
        throw new Error('群晖返回了一个页面或接口消息，下载未写入。');
      }
    }
    if (response.arrayBuffer.byteLength !== expectedSize) {
      throw new Error('下载的大小与目录记录不同，文件可能刚刚变更。请重试。');
    }
    return response.arrayBuffer;
  }
}
