import { ButtonComponent, Modal, PluginSettingTab, Setting } from 'obsidian';
import type { App } from 'obsidian';
import type { SynologyClient } from './nas.ts';
import type SynologyReader from './main.ts';

export class CredentialsModal extends Modal {
  private clearPassword = () => {};

  constructor(app: App, private readonly target: string, private readonly submit: (password: string, otp: string) => void) {
    super(app);
  }

  onOpen(): void {
    this.setTitle('登录群晖');
    this.contentEl.createEl('p', { text: this.target });
    const form = this.contentEl.createEl('form');
    let password!: HTMLInputElement;
    let verification!: HTMLInputElement;
    new Setting(form)
      .setName('DSM 密码')
      .addText(text => {
        password = text.inputEl;
        password.type = 'password';
        password.required = true;
        password.autocomplete = 'off';
        password.setAttribute('aria-label', 'DSM 密码');
      });
    new Setting(form)
      .setName('动态验证码（可选）')
      .addText(text => {
        verification = text.inputEl;
        verification.inputMode = 'numeric';
        verification.autocomplete = 'one-time-code';
        verification.setAttribute('aria-label', '动态验证码');
      });

    this.clearPassword = () => {
      password.value = '';
      verification.value = '';
    };
    form.createEl('p', { text: '密码和验证码仅用于本次登录。' });
    const button = new ButtonComponent(form).setButtonText('连接').setCta();
    button.buttonEl.type = 'submit';
    form.addEventListener('submit', event => {
      event.preventDefault();
      const enteredPassword = password.value;
      const otp = verification.value.trim();
      if (!enteredPassword) return;
      this.close();
      this.submit(enteredPassword, otp);
    });
  }

  onClose(): void {
    this.clearPassword();
    this.contentEl.empty();
  }
}

export class FolderModal extends Modal {
  private openForSelection = false;
  private loading = false;

  constructor(
    app: App,
    private readonly client: SynologyClient,
    private readonly choose: (path: string) => void,
    private readonly showError: (error: unknown) => string,
  ) {
    super(app);
  }

  onOpen(): void {
    this.openForSelection = true;
    this.setTitle('选择群晖目录');
    void this.browse('');
  }

  onClose(): void {
    this.openForSelection = false;
    this.contentEl.empty();
  }

  private async browse(path: string): Promise<void> {
    if (this.loading) return;
    this.loading = true;
    const { contentEl } = this;
    contentEl.empty();
    contentEl.createEl('p', { text: path || '共享文件夹' });
    if (path) {
      const buttons = contentEl.createDiv();
      new ButtonComponent(buttons)
        .setButtonText('返回上一级')
        .onClick(() => void this.browse(path.slice(0, path.lastIndexOf('/'))));
      new ButtonComponent(buttons)
        .setButtonText('使用此目录')
        .setCta()
        .onClick(() => {
          this.close();
          this.choose(path);
        });
    }

    const message = contentEl.createEl('p', { text: '正在读取目录…' });
    try {
      const folders = path
        ? (await this.client.list(path))
            .filter(entry => entry.kind === 'folder')
            .map(entry => ({ name: entry.name, path: path + '/' + entry.name }))
        : await this.client.listShares();
      if (!this.openForSelection) return;

      message.remove();
      if (!folders.length) contentEl.createEl('p', { text: path ? '没有子目录。' : '没有可访问的共享文件夹。' });
      for (const folder of folders.sort((a, b) => a.name.localeCompare(b.name))) {
        new Setting(contentEl)
          .setName(folder.name)
          .addButton(button => button.setButtonText('打开').onClick(() => void this.browse(folder.path)));
      }
    } catch (error) {
      if (this.openForSelection) message.setText(this.showError(error));
    } finally {
      this.loading = false;
    }
  }
}

export class ReaderSettingsTab extends PluginSettingTab {
  constructor(app: App, private readonly reader: SynologyReader) {
    super(app, reader);
  }

  display(): void {
    const { containerEl } = this;
    containerEl.empty();
    let { address, account } = this.reader.settings;

    new Setting(containerEl)
      .setName('DSM HTTPS 地址')
      .setDesc('填写手机可访问的 DSM 地址，使用设备信任的 HTTPS 证书。')
      .addText(text => {
        text.inputEl.type = 'url';
        text.inputEl.autocapitalize = 'none';
        text.inputEl.autocomplete = 'off';
        text.setPlaceholder('https://nas.example.com:5001')
          .setValue(address)
          .onChange(value => { address = value; });
      });
    new Setting(containerEl)
      .setName('DSM 账号')
      .addText(text => {
        text.inputEl.autocapitalize = 'none';
        text.inputEl.autocomplete = 'username';
        text.setValue(account).onChange(value => { account = value; });
      });
    new Setting(containerEl)
      .setName('连接')
      .setDesc(this.reader.connected ? '已通过 File Station 连接测试。' : '连接测试时输入密码。')
      .addButton(button => button.setButtonText('测试连接').setCta()
        .onClick(() => this.reader.testConnection(address, account)))
      .addButton(button => button.setButtonText('断开').setDisabled(!this.reader.connected)
        .onClick(() => this.reader.disconnect()));
    new Setting(containerEl)
      .setName('群晖目录')
      .setDesc(this.reader.settings.folder || '选择远端笔记及附件所在目录。')
      .addButton(button => button.setButtonText('选择目录')
        .onClick(() => this.reader.pickFolder(address, account)));
    new Setting(containerEl)
      .setName('增量下载')
      .setDesc(this.reader.lastResult || '将所选目录的内容下载到当前笔记库。')
      .addButton(button => button.setButtonText('下载更新')
        .onClick(() => this.reader.download(address, account)));
  }
}
