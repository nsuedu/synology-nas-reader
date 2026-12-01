import { Notice, Plugin, TFile, TFolder, normalizePath, requestUrl } from 'obsidian';
import { SessionExpiredError, SynologyClient } from './nas.ts';
import type { NasRequest, NasResponse } from './nas.ts';
import { isNasFolder, normalizeAddress, readSettings } from './settings.ts';
import { downloadChanges, hashBytes, restoreIndex } from './sync.ts';
import type { LocalFiles, SyncReport } from './sync.ts';
import { CredentialsModal, FolderModal, ReaderSettingsTab } from './ui.ts';

async function requestNas(request: NasRequest): Promise<NasResponse> {
  const response = await requestUrl({ ...request, throw: false });
  return { status: response.status, headers: response.headers, arrayBuffer: response.arrayBuffer };
}

export default class SynologyReader extends Plugin {
  settings = readSettings(null);
  lastResult = '';
  private client: SynologyClient | null = null;
  private settingsTab: ReaderSettingsTab | null = null;
  private busy = false;
  private active = false;

  get connected(): boolean {
    return this.client !== null;
  }

  async onload(): Promise<void> {
    this.active = true;
    this.settings = readSettings(await this.loadData());
    this.settingsTab = new ReaderSettingsTab(this.app, this);
    this.addSettingTab(this.settingsTab);
    this.addCommand({
      id: 'download-updates',
      name: '下载群晖更新',
      callback: () => this.download(this.settings.address, this.settings.account),
    });
  }

  onunload(): void {
    this.active = false;
    this.dropSession();
  }

  disconnect(): void {
    if (!this.available()) return;
    this.dropSession();
    this.refreshSettings();
    new Notice('已断开群晖连接。');
  }

  testConnection(address: string, account: string): void {
    this.authorize(address, account, () => {
      new Notice('连接成功，已验证 File Station 访问。');
    }, true);
  }

  pickFolder(address: string, account: string): void {
    this.authorize(address, account, client => {
      new FolderModal(this.app, client, path => {
        if (this.client !== client || !isNasFolder(path)) {
          new Notice('请重新连接后选择目录。');
          return;
        }
        void this.run(async () => {
          await this.saveSettings({ ...this.settings, folder: path });
          this.lastResult = '';
        });
      }, error => this.errorMessage(error, client)).open();
    });
  }

  download(address: string, account: string): void {
    this.authorize(address, account, async client => {
      const { folder } = this.settings;
      if (!folder) {
        new Notice('请先在插件设置中选择群晖目录。');
        return;
      }
      await this.sync(client, folder);
    });
  }

  private available(): boolean {
    if (!this.active) return false;
    if (this.busy) {
      new Notice('群晖操作进行中，请稍后。');
      return false;
    }
    return true;
  }

  private authorize(
    address: string,
    account: string,
    action: (client: SynologyClient) => Promise<void> | void,
    forceLogin = false,
  ): void {
    if (!this.available()) return;
    let origin: string;
    try {
      origin = normalizeAddress(address);
      account = account.trim();
      if (!account) throw new Error('请先填写群晖账号。');
    } catch (error) {
      new Notice(this.errorMessage(error));
      return;
    }

    const sameTarget = this.settings.address === origin && this.settings.account === account;
    const existing = this.client;
    if (sameTarget && existing && !forceLogin) {
      void this.run(() => action(existing), existing);
      return;
    }

    new CredentialsModal(this.app, origin + ' · ' + account, (password, otp) => {
      void this.run(async () => {
        const progress = new Notice('正在测试群晖连接…', 0);
        let client: SynologyClient | undefined;
        try {
          client = await SynologyClient.connect(origin, account, password, otp, requestNas);
          password = '';
          otp = '';
          await client.listShares();
          if (!this.active) throw new Error('连接已取消。');
          await this.saveSettings({
            address: origin,
            account,
            folder: sameTarget ? this.settings.folder : '',
          });
          if (!this.active) throw new Error('连接已取消。');

          this.dropSession();
          this.client = client;
          if (!sameTarget) this.lastResult = '';
        } catch (error) {
          if (client) void client.logout().catch(() => {});
          throw error;
        } finally {
          password = '';
          otp = '';
          progress.hide();
        }
        try {
          await action(client);
        } catch (error) {
          if (this.active) new Notice(this.errorMessage(error, client), 8000);
        }
      });
    }).open();
  }

  private async run(action: () => Promise<void> | void, client?: SynologyClient): Promise<void> {
    if (!this.available()) return;
    this.busy = true;
    try {
      await action();
    } catch (error) {
      if (this.active) new Notice(this.errorMessage(error, client), 8000);
    } finally {
      this.busy = false;
      if (this.active) this.refreshSettings();
    }
  }

  private dropSession(): void {
    const client = this.client;
    this.client = null;
    if (client) void client.logout().catch(() => {});
  }

  private errorMessage(error: unknown, client?: SynologyClient): string {
    if (error instanceof SessionExpiredError && client && this.client === client) {
      this.dropSession();
    }
    return error instanceof Error ? error.message : '群晖操作失败，请重试。';
  }

  private refreshSettings(): void {
    if (this.settingsTab?.containerEl.isConnected) this.settingsTab.display();
  }

  private async saveSettings(input: typeof this.settings): Promise<void> {
    const settings = readSettings(input);
    await this.saveData(settings);
    this.settings = settings;
  }

  private async sync(client: SynologyClient, root: string): Promise<void> {
    const target = JSON.stringify([this.settings.address, this.settings.account, root]);
    const key = this.manifest.id + ':download-index:v1:' + hashBytes(new TextEncoder().encode(target).buffer);
    const index = restoreIndex(this.app.loadLocalStorage(key));
    const progress = new Notice('正在下载更新，请保持 Obsidian 在前台…', 0);
    try {
      const report = await downloadChanges(
        client, this.localFiles(), root, index, this.app.vault.configDir,
        () => this.active && this.client === client,
      );
      this.lastResult = this.describeReport(report);
      new Notice(this.lastResult, 9000);
    } catch (error) {
      this.lastResult = '下载已中断，重试会沿用已下载文件的记录。';
      throw error;
    } finally {
      progress.hide();
      try {
        this.app.saveLocalStorage(key, [...index.entries()]);
      } catch {
        if (this.active) new Notice('设备无法保存下载索引，下次可能需要重新核对文件。', 8000);
      }
    }
  }

  private describeReport(report: SyncReport): string {
    const counts = `下载 ${report.downloaded} 个，无须下载 ${report.unchanged} 个，跳过冲突 ${report.conflicts.length} 个，失败 ${report.failed.length} 个。`;
    const details = [
      ...report.conflicts.slice(0, 3).map(path => '保留本地文件 ' + path),
      ...report.failed.slice(0, 3).map(file => '未下载 ' + file.path + ' · ' + file.message),
    ];
    return [counts, ...details].join('\n');
  }

  private localFiles(): LocalFiles {
    const { vault } = this.app;
    return {
      exists: path => vault.getAbstractFileByPath(normalizePath(path)) instanceof TFile,
      read: async path => {
        const file = vault.getAbstractFileByPath(normalizePath(path));
        if (!file) return null;
        if (!(file instanceof TFile)) throw new Error('同名目录阻止了下载。');
        return vault.readBinary(file);
      },
      write: async (relativePath, contents, mtime, previous) => {
        const path = normalizePath(relativePath);
        const options = { mtime: mtime * 1000 };
        const existing = vault.getAbstractFileByPath(path);
        if (previous) {
          if (!(existing instanceof TFile)) throw new Error('本地文件已变更。');
          // Check again before replacing a file that may be open in the editor.
          const current = await vault.readBinary(existing);
          if (hashBytes(current) !== hashBytes(previous)) throw new Error('本地文件已变更。');
          await vault.modifyBinary(existing, contents, options);
          return;
        }
        if (existing) throw new Error('同名本地文件已存在。');
        const parents = path.split('/').slice(0, -1);
        let folder = '';
        for (const part of parents) {
          folder = folder ? folder + '/' + part : part;
          const entry = vault.getAbstractFileByPath(folder);
          if (!entry) await vault.createFolder(folder);
          else if (!(entry instanceof TFolder)) throw new Error('同名本地文件阻止了创建目录。');
        }
        // createBinary fails if a file appeared at this path during folder creation.
        await vault.createBinary(path, contents, options);
      },
    };
  }
}
