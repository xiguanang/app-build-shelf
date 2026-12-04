# AppBuildShelf

[English](README.md)

![AppBuildShelf 产品总览](assets/readme/zh-CN/hero-banner.png)

面向小团队、可自行部署的轻量应用测试包分发平台。集中管理 Android APK 与 iOS IPA，支持首次安装向导、应用级访问门禁与独立对外版本安装页。

基于 TypeScript、Express、EJS 与 SQLite 构建，单机单实例运行，安装包存储于独立数据目录。

## 功能

- **多应用与多版本管理**：统一管理 Android（APK）与 iOS（IPA）测试包，支持为应用配置自定义图标（PNG / WebP / JPEG，最大 2 MiB，支持选图、拖拽或剪贴板直接粘贴），按环境、版本号、构建号与更新说明归档，随时查看、编辑或清理历史版本。
- **独立安装页与扫码安装**：每次发版自动生成专属安装页面与二维码，发给测试或同事即可直接扫码下载安装，无需登录管理后台；可按应用决定是否在安装页展示历史版本。
- **灵活的安装权限控制**：每个应用可独立选择「公开安装」「密码安装」或「问答验证安装」，后台随时查看、一键复制分享信息，修改验证规则后既有访问权限立即失效。
- **防直链盗刷保护**：安装包下载统一由安装页发放短时有效链接，防止包文件被绕过验证直接抓取，同时不影响 Android 下载与 iOS 扫码在线安装。
- **开箱即用与安全找回**：首次打开浏览器即可完成管理员账号初始化，无需提前在配置文件里写密码；忘记密码时，也可通过服务器配置安全找回。
- **品牌与多语言定制**：支持自定义站点名称、Logo 与页脚文案，内置中文与英文界面及自定义时区，轻松融入团队内部环境。

## 界面预览

### 移动端扫码安装流程（访问门禁 -> 一键安装 -> 历史版本）

![移动端扫码安装流程](assets/readme/zh-CN/mobile-install.png)

### 应用列表与创建应用

![应用列表与创建应用](assets/readme/zh-CN/apps-overview.png)

### 版本归档与上传发版

![版本归档与上传发版](assets/readme/zh-CN/app-releases.png)

### 版本详情、二维码与一键复制分享

![版本详情与扫码分享](assets/readme/zh-CN/release-share.png)

<details>
<summary>更多界面：首次安装向导与系统设置</summary>

#### 首次安装向导（`/setup`）

![首次安装向导](assets/readme/zh-CN/first-run-setup.png)

#### 系统设置（`/settings`）

![系统设置](assets/readme/zh-CN/system-settings.png)

</details>

## 快速开始

### 方式一：Node.js 运行

需要 Node.js 24（具体版本见 [.nvmrc](.nvmrc)），在项目根目录执行：

```sh
git clone https://github.com/xiguanang/app-build-shelf.git
cd app-build-shelf
nvm use
npm ci --ignore-scripts
cp -n .env.example .env
```

本地开发无需任何必填环境变量，直接启动开发服务：

```sh
npm run dev
```

浏览器打开 `http://localhost:3000`，按 `/setup` 安装向导设置管理员用户名、密码（至少 8 位）以及站点名称、页脚、对外地址和允许的管理来源即可进入管理后台。进入后台后可随时在顶栏「系统设置」（`/settings`）热更新上述配置或修改管理员账号与密码。

编译后以生产模式运行：

```sh
npm run build
npm start
```

如需本地打包上传服务器、了解独立 env 文件与启动命令直接注入两种配置方式，以及 `systemd` / PM2 常驻部署，详见 [Node.js 部署指南（Wiki）](https://github.com/xiguanang/app-build-shelf/wiki/Deploy-with-Node.zh-CN)。

### 方式二：Docker Compose 部署

仓库提供 [Dockerfile](Dockerfile) 与 [compose.yaml](compose.yaml)。容器以非 root 用户 `node` 运行，所有运行数据存于容器内 `/data`。

1. 在宿主机准备持久化数据目录，并赋予容器内 `node` 用户（默认 UID/GID `1000`）可写权限：

```sh
mkdir -p /srv/app-build-shelf/data
chown 1000:1000 /srv/app-build-shelf/data
```

2. 在仓库目录外创建配置文件（例如 `/srv/app-build-shelf/app.env`）：

```dotenv
APP_BUILD_SHELF_DATA_DIR=/srv/app-build-shelf/data
APP_BUILD_SHELF_PORT=3000
TRUSTED_PROXY_CIDRS=127.0.0.1/32
APP_LOCALE=zh-CN
TIME_ZONE=Asia/Shanghai
```

3. 构建并启动服务：

```sh
docker compose --env-file /srv/app-build-shelf/app.env config --quiet
docker compose --env-file /srv/app-build-shelf/app.env build
docker compose --env-file /srv/app-build-shelf/app.env up -d
```

`compose.yaml` 默认仅绑定宿主机 `127.0.0.1:3000`，适用于反向代理部署在宿主机的场景；若反向代理同样运行在容器中，请改用共享 Docker 网络并移除宿主机 `ports` 映射。

## 环境变量配置

`npm run dev` 与 `npm start` 读取当前工作目录的 `.env`，同名进程环境变量优先。修改底层环境变量后需重启服务生效；站点名称、页脚文案、Logo 站点名显示、对外站点地址、管理来源白名单、发版环境与构建标签、单包上传上限（MiB）、登录会话有效期（天）及页面时间展示时区均持久化于数据库，在 `/setup` 或后台「系统设置」（`/settings`）中修改后即时生效。

| 变量 | 说明与默认值 |
| --- | --- |
| `SESSION_SECRET` | 选填。若填写须为至少 32 随机字节的标准 Base64 编码；留空时首次 `/setup` 自动生成并持久化于 SQLite。 |
| `PASSWORD_RESET_ENABLED` | 选填布尔值，默认 `false`。仅忘记管理员密码时临时设为 `true`。 |
| `PASSWORD_RESET_SECRET` | 当 `PASSWORD_RESET_ENABLED=true` 时必填，至少 16 个字符。 |
| `APP_LOCALE` | 选填，系统显示语言：`zh-CN`（默认）或 `en`（兼容 `zh`、`en-US` 等简写），不支持的值在启动时直接报错。 |
| `TIME_ZONE` | 选填，首次初始化或旧库迁移时作为默认展示时区种子（合法 IANA 时区名称，如 `Asia/Shanghai`、`UTC`）；留空时默认跟随服务器自身时区，初始化后在后台「系统设置」管理。 |
| `DATA_DIR` | 选填绝对路径；默认项目根目录下的 `data/`（Docker 容器内固定为 `/data`）。 |
| `NODE_ENV` | 本地设为 `development`，生产设为 `production`。 |
| `HOST`、`PORT` | 默认 `127.0.0.1`、`3000`。 |
| `TRUSTED_PROXY_CIDRS` | 实际可信反向代理的 IP / CIDR，逗号分隔。`compose.yaml` 中必填；直接运行 Node 时默认不信任代理头。 |
| `UPLOAD_TIMEOUT_SECONDS` | 上传超时时间（秒），默认 `1800`。 |
| `SHUTDOWN_TIMEOUT_SECONDS` | 优雅停服等待时间（秒），默认 `30`。 |
| `ALLOWED_ORIGINS` | 选填运维兜底白名单。通常留空并在后台「系统设置」管理；若配置，将与数据库白名单取并集，便于换域名时应急放行。 |
| `APP_BUILD_SHELF_DATA_DIR` | 仅 Docker Compose 使用：必填，挂载至容器 `/data` 的宿主机绝对路径。 |
| `APP_BUILD_SHELF_PORT` | 仅 Docker Compose 使用：映射到容器 `3000` 端口的宿主机回环端口，默认 `3000`。 |

## 使用与访问边界

1. 首次启动访问 `/setup` 完成初始化后，安装向导永久关闭；后续通过 `/login` 使用用户名与密码登录后台。
2. 创建应用并设置安装方式（公开 / 密码 / 回答问题）及「是否在下载页底部显示历史版本」开关；iOS 应用需配置固定 Bundle ID。
3. 上传 APK 或 IPA，系统生成固定对外安装页 `/s/:releaseId` 与二维码。
4. 测试人员无需后台账号，直接打开 `/s/:releaseId` 或扫码：按应用规则验证后 2 小时内免重复验证，管理员修改安装规则或凭据后旧解锁态与下载凭证立即失效。
5. 底层 APK、`manifest.plist` 与 IPA 文件端点均强制校验 15 分钟有效签名 Token，无有效 Token 直接返回 HTTP 403。

> **iOS 安装说明**：iOS 在线安装需要目标设备可访问且证书受信任的 HTTPS 域名，以及符合设备与签名条件的 IPA。平台不负责应用构建、重签名或证书管理。

## 运维要点

### 反向代理与 HTTPS

- 生产环境必须通过 HTTPS 对外提供服务（Secure Cookie 与 iOS OTA 均依赖 HTTPS）。
- 反向代理应保留真实 `Host`、覆写来自公网的转发头，并在 `TRUSTED_PROXY_CIDRS` 中仅填写实际代理来源 IP / CIDR。
- 将代理请求体上限调至略高于 `MAX_PACKAGE_BYTES`（默认 250 MiB 建议设为 `260m`），关闭上传请求缓冲，并确保代理读写超时覆盖大文件上传耗时。
- 勿向公网暴露 `/healthz`，也不要把 `DATA_DIR` 配置为静态文件目录。

### 忘记管理员密码重置

1. 在 `.env`（或容器环境变量）中临时设置 `PASSWORD_RESET_ENABLED=true` 与至少 16 位随机字符串的 `PASSWORD_RESET_SECRET`，重启服务（容器需重新创建）。
2. 打开 `/reset-password`，通过重置密钥校验后在 10 分钟内提交新密码；提交后所有旧会话立即失效。
3. 用新密码登录确认无误后，**立即将 `PASSWORD_RESET_ENABLED` 改回 `false`、清空 `PASSWORD_RESET_SECRET` 并重启服务**。

### 数据目录与备份

全部业务数据位于 `DATA_DIR`（包含 `app.sqlite`、WAL/SHM 文件与 `packages/` 目录）。备份前请先正常停止服务，待 SQLite 落盘后完整归档整个 `DATA_DIR` 目录。

## 本地开发

```sh
npm run typecheck
npm test
```

`npm test` 会先执行构建，再使用独立临时目录和本地回环服务运行测试，不影响本机数据。

## 问题反馈与许可

使用中的问题与建议请通过仓库 [Issues](https://github.com/xiguanang/app-build-shelf/issues) 反馈（提交前请脱敏，勿附 `.env`、密码、数据库或真实安装包）。

本项目采用 [MIT License](LICENSE) 开源，Copyright (c) 2026 西瓜馕。页面中内联的 Apple / Android 平台图标来自 Tabler Icons（MIT 许可，详见 [public/platform-icons.LICENSE.txt](public/platform-icons.LICENSE.txt)）。
