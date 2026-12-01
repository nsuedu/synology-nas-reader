# Synology NAS Reader

Download notes and attachments from a selected folder on a Synology NAS. This plugin uses the File Station Web API and works in the Obsidian vault on your device, including on iPhone. The current interface is in Simplified Chinese.

## Requirements and privacy

The plugin is free. It requires a Synology DSM account with permission to use File Station and read the selected folder. All network requests are used to sign in to, list folders on, or download files from the configured DSM HTTPS endpoint. The plugin has no telemetry and reads or writes local files only inside the current Obsidian vault.

The plugin settings store the NAS address, account name, and selected folder. The password, verification code, and session ID are kept in memory. Use a trusted DSM HTTPS endpoint that serves the API directly. The public Obsidian request API follows redirects according to the host app’s behavior.

支持 Obsidian 1.8.7 或更新版本。插件使用群晖 File Station API，把所选目录的笔记和附件增量下载到当前库。

## 在 iPhone 上试用

社区市场版上线后，从「设置 → 第三方插件 → 浏览」搜索 **Synology NAS Reader**，安装后从步骤 5 开始配置。

若通过 GitHub 试用构建，可以在本地试用库使用社区插件 **Pluscan** 导入插件文件。Pluscan 需要 Obsidian 1.13.0 或更新版本。

1. 打开本地试用库，在「设置 → 第三方插件 → 浏览」搜索并启用 **Pluscan**。
2. 在 Pluscan 的 GitHub Releases 安装入口输入本仓库地址，选定要安装的版本。
3. 检查版本和插件名称 **Synology NAS Reader**，确认安装。
4. 在「已安装插件」启用 **Synology NAS Reader**。可以关闭 Pluscan，再进入 Synology NAS Reader 的设置。
5. 填写手机能直接访问的 DSM HTTPS 地址和账号，点击「测试连接」，在弹窗里输入密码。
6. 点击「选择目录」，打开共享文件夹并选中笔记根目录，再点击「下载更新」。也可在命令面板执行「下载群晖更新」。

[Pluscan 社区市场页面](https://community.obsidian.md/plugins/pluscan)

例如，地址可填 `https://nas.example.com:5001` 或由反向代理直接提供 DSM API 的 HTTPS 主地址。证书必须受设备信任，登录入口应能直接访问 DSM 的 `/webapi/`，无需先经过网页登录或跳转。用户需要 File Station 和目标目录的读取权限，可使用专用只读账号。

手动安装时，将单插件 ZIP 解压，把 `main.js` 和 `manifest.json` 放进所选库的 `.obsidian/plugins/synology-nas-reader/`，然后在 Obsidian 启用。iOS 的「文件」App 默认隐藏 `.obsidian`，可以用支持显示隐藏文件的文件管理器处理。[Obsidian 配置目录说明](https://obsidian.md/help/configuration-folder)

## 下载规则

- 所选 NAS 目录对应当前 Obsidian 库的根目录。文件保留相对路径。附件如果放在统一目录（例如 `_attachments/`），请选择同时包含笔记和附件的上一级目录。
- 首次下载新文件，之后按 NAS 的修改时间和文件大小判断变化。会保留手机上已编辑过的文件，同名冲突会显示在结果里。NAS 删除或改名时，手机上的旧文件会保留。
- 默认跳过隐藏路径、`private`、群晖回收站以及 Obsidian 配置目录。下载需要 Obsidian 保持在前台。
- 插件配置只保存 NAS 地址、账号和目录。增量索引保存在 Obsidian 的设备本地存储。密码、验证码和 DSM SID 只用于当次运行，重新打开 Obsidian 后会再次请求登录。
- 插件用 Obsidian 的 `requestUrl` 发请求。该接口的公开参数没有关闭自动重定向的选项，因此请使用可信且无需跳转的 DSM 地址。

## 本地构建与验证

使用 Node.js 22 或更新版本。

```sh
npm ci
npm test
npm run build
npm run smoke
```

构建产物为 `build/synology-nas-reader/main.js` 和 `manifest.json`。模拟测试覆盖登录、目录分页、增量下载、附件原样保存、本地修改冲突以及持久化配置中无凭据。实际 iPhone 和 DSM 连接需要现场验证。

## License

[MIT](LICENSE). The bundle includes [@noble/hashes](https://github.com/paulmillr/noble-hashes) by Paul Miller under the MIT license. The bundle carries both license notices. Synology NAS Reader is an independent project.
