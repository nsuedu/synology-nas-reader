const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { runInNewContext } = require('node:vm');
const { test } = require('node:test');

class Element {
  children = [];
  events = new Map();

  constructor(tag = '', text = '') {
    this.tag = tag;
    this.text = text;
    this.value = '';
    this.isConnected = true;
  }
  createEl(tag, options = {}) {
    const child = new Element(tag, options.text);
    this.children.push(child);
    return child;
  }
  createDiv() { return this.createEl('div'); }
  empty() { this.children = []; }
  setText(text) { this.text = text; }
  setAttribute() {}
  addEventListener(event, handle) { this.events.set(event, handle); }
  remove() { this.isConnected = false; }
  find(test) {
    if (this.isConnected && test(this)) return this;
    if (!this.isConnected) return undefined;
    return this.children.map(child => child.find(test)).find(Boolean);
  }
}

test('built plugin connects, selects a folder, downloads twice and persists no secrets', async () => {
  const requests = [];
  const notices = [];
  const saved = [];
  const storage = new Map();
  const files = new Map();
  const folders = new Map();
  let modal;
  const pack = data => Uint8Array.from(data).buffer;
  const encode = text => new TextEncoder().encode(text).buffer;
  const json = data => ({
    status: 200, headers: { 'content-type': 'application/json' },
    arrayBuffer: encode(JSON.stringify({ success: true, data })),
  });
  const attachment = pack([1, 0, 255, 13]);
  let note = 'one';
  let mtime = 100;
  const settle = () => new Promise(resolve => setImmediate(resolve));
  class TFile {
    constructor(data) { this.data = data; }
  }
  class TFolder {}
  class ButtonComponent {
    constructor(root) { this.buttonEl = root.createEl('button'); }
    setButtonText(text) { this.buttonEl.setText(text); return this; }
    setCta() { return this; }
    setDisabled(disabled) { this.buttonEl.disabled = disabled; return this; }
    onClick(callback) { this.buttonEl.addEventListener('click', callback); return this; }
  }
  class Setting {
    constructor(root) { this.element = root.createEl('setting'); }
    setName(text) { this.element.setText(text); return this; }
    setDesc(text) { this.element.desc = text; return this; }
    addButton(callback) { callback(new ButtonComponent(this.element)); return this; }
    addText(callback) {
      const inputEl = this.element.createEl('input');
      const field = {
        inputEl,
        setPlaceholder: () => field,
        setValue: value => { inputEl.value = value; return field; },
        onChange: handle => { inputEl.addEventListener('change', handle); return field; },
      };
      callback(field);
      return this;
    }
  }
  class Modal {
    contentEl = new Element('modal');
    constructor() { modal = this; }
    open() { this.onOpen(); }
    close() { this.onClose(); }
    setTitle() {}
  }
  class Plugin {
    app = {
      loadLocalStorage: key => storage.get(key),
      saveLocalStorage: (key, value) => storage.set(key, value),
      vault: {
        configDir: '.obsidian',
        getAbstractFileByPath: path => files.get(path) ?? folders.get(path) ?? null,
        readBinary: async file => file.data,
        createFolder: async path => { folders.set(path, new TFolder()); },
        createBinary: async (path, data) => { files.set(path, new TFile(data)); },
        modifyBinary: async (file, data) => { file.data = data; },
      },
    };
    manifest = { id: 'synology-nas-reader' };
    async loadData() { return null; }
    async saveData(value) { saved.push(JSON.parse(JSON.stringify(value))); }
    addSettingTab(tab) { this.tab = tab; tab.display(); }
    addCommand(command) { this.command = command; }
  }
  class PluginSettingTab { containerEl = new Element('settings'); }
  class Notice {
    constructor(message) { notices.push(message); }
    hide() {}
  }
  const obsidian = {
    Plugin, PluginSettingTab, Modal, ButtonComponent, Setting, Notice, TFile, TFolder,
    normalizePath: path => path,
    requestUrl: async request => {
      requests.push(request);
      assert.equal(new URL(request.url).origin, 'https://nas.example.test:5001');
      const form = new URLSearchParams(request.body);
      const method = form.get('method');
      if (method === 'login') {
        assert.equal(form.get('passwd'), 'synthetic-password');
        return json({ sid: 'synthetic-session' });
      }
      if (method) assert.equal(form.get('_sid'), 'synthetic-session');
      if (method === 'logout') return json({});
      if (method === 'list_share') return json({ shares: [{ name: 'Vault', path: '/Vault' }], total: 1 });
      if (method === 'list') {
        const path = form.get('folder_path');
        const items = path === '/Vault'
          ? [{ name: 'Guide.md', isdir: false, additional: { size: 3, time: { mtime } } },
             { name: '_attachments', isdir: true }]
          : [{ name: 'a.bin', isdir: false, additional: { size: 4, time: { mtime: 100 } } }];
        return json({ files: items, total: items.length });
      }
      if (method === 'download') {
        const path = JSON.parse(form.get('path'))[0];
        return {
          status: 200, headers: { 'content-disposition': 'attachment' },
          arrayBuffer: path.endsWith('/Guide.md') ? encode(note) : attachment,
        };
      }
      const api = { minVersion: 1, maxVersion: 7, path: 'entry.cgi' };
      return json({ 'SYNO.API.Auth': api, 'SYNO.FileStation.List': api, 'SYNO.FileStation.Download': api });
    },
  };
  const context = {
    module: { exports: {} },
    require: name => {
      assert.equal(name, 'obsidian', 'bundle must only import the mobile Obsidian module');
      return obsidian;
    },
    Uint8Array, Uint32Array, ArrayBuffer, DataView, URL, URLSearchParams, TextDecoder, TextEncoder,
  };
  const code = readFileSync('build/synology-nas-reader/main.js', 'utf8');
  runInNewContext(code, context);
  const reader = new context.module.exports.default();
  await reader.onload();
  const settings = reader.tab.containerEl;
  const find = (root, tag, text) => {
    const el = root.find(el => el.tag === tag && (text === undefined || el.text === text));
    assert.ok(el, `missing ${tag} ${text ?? ''}`);
    return el;
  };
  const click = (root, text) => find(root, 'button', text).events.get('click')();
  const input = (title, value) => find(find(settings, 'setting', title), 'input').events.get('change')(value);

  input('DSM HTTPS 地址', 'https://nas.example.test:5001');
  input('DSM 账号', 'reader');
  click(settings, '测试连接');
  const password = modal.contentEl.find(element => element.type === 'password');
  password.value = 'synthetic-password';
  find(modal.contentEl, 'form').events.get('submit')({ preventDefault() {} });
  assert.equal(password.value, '');
  await settle();
  assert.ok(notices.some(message => message.includes('连接成功')));

  click(settings, '选择目录');
  await settle();
  click(modal.contentEl, '打开');
  await settle();
  click(modal.contentEl, '使用此目录');
  await settle();
  click(settings, '下载更新');
  await settle();
  assert.equal(new TextDecoder().decode(files.get('Guide.md').data), 'one');
  assert.deepEqual(files.get('_attachments/a.bin').data, attachment);

  note = 'two';
  mtime++;
  reader.command.callback();
  await settle();
  assert.equal(new TextDecoder().decode(files.get('Guide.md').data), 'two');
  assert.equal(requests.filter(request => new URLSearchParams(request.body).get('method') === 'download').length, 3);
  assert.deepEqual(saved.at(-1), { address: 'https://nas.example.test:5001', account: 'reader', folder: '/Vault' });
  assert.doesNotMatch(JSON.stringify([saved, Array.from(storage)]), /synthetic-password|synthetic-session/);
  assert.ok(requests.every(request => !/synthetic-password|synthetic-session/.test(request.url)));
  reader.onunload();
  await settle();
});
