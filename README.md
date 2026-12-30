# dsh-an-shore · 岸 · 潮生

给 **[dsh-world](https://github.com/chenkezhen480/dsh-world)** 用的独立手机端通道（DSH 插件）。手机浏览器打开一个地址，就能和世界里的她聊天、看小屋和手账、看今天的世界状态、去 108 个地方出游。

端口和收发都在 **DSH 自己的进程里**，随 DSH 启停：没有 `.bat`、没有第二个 Node 进程。它只调用 dsh-world 已有的桥接和控制台接口，不修改 dsh-world 源码。

这是从 dsh-world 主仓库拆出来独立维护的 `an` 模块：World 侧负责删除内置副本（见 [dsh-world#169](https://github.com/chenkezhen480/dsh-world/pull/169)），本仓库负责手机端页面与通道本体。

## 功能

- **聊天**：家会话文字（每条最多 2000 个 Unicode 码点）、图片（页面先压到 1280 宽）、任意文件（≤20 MB）。回复整批先存本机再逐段显示；支持草稿、引用、收藏、搜索、导出 TXT、发件箱与离线重开恢复；保留最近 120 条本机气泡。
- **思考与回复归属**：用 World 递话返回的 `words.id` 认领她这一轮的回答，过滤 `tool-call` 旁白，`turn/end` 收口；兼容旧版无 `source` 事件。
- **潮生海景与头像**：按 World 时区显示海景和今日；头像静态存储在浏览器当前连接和世界；衣橱形象与头像独立。
- **世界状态与花费**：从 World 快照读取家会话状态和今日估算花费；页面可见时约 15 秒刷新一次忙时状态、其他约每分钟。默认只读。
- **岸边手账**：信笺、约定、随笔、时间胶囊；按连接和世界隔离，本地存储，最多 2000 条、每条 3000 字。分享经发件箱发送一次，需用户确认且可能消耗模型费用。
- **出去玩**：108 景、18 册，选目的地、行李和时长；可选亲笔信走普通聊天邀请，回程寄明信片（没有可用回复时寄本地「岸 · 风景短笺」）。
- **小屋与低画质注入**：反代 World 的 `/w/*` 页面与接口；对 World 小屋注入低画质补丁以省手机内存，升级 World 后失效会在 `/diag` 报告中体现。
- **多世界**：`worldIds` 里列出的世界能在顶栏切换；聊天缓存、发件箱、照片、手账等按 `worldId` 隔离；人设名随当前世界快照更新。
- **岸桥配对（可选，需要 EasyTier 运行时）**：插件自己托管电脑端 EasyTier 核心，`/an/<secret>/pair` 提供配对二维码页；手机页面设置→连接里也有入口。没放运行时文件时不启动、不监听 18890、不写配置。二维码生成库 qrcode-generator 2.0.4（MIT）已随包内置在 `assets/qrcode-generator/`，npm 依赖没装上（手工解包、一键安装包）时自动使用自带副本，不依赖 `node_modules`。
- **两种界面**：默认是当前界面（衣橱 / 手账 / 潮汐 / 108 景等）；设置 `classicUI: true` 使用经典界面（附件、连发合并、设置里检查更新、花园、旧版手账 / 出游等；对应之前桌面 fork 版的页面）。
- **可选小人**：使用 `dsh-pet` 的逐帧透明 WebP；帧文件约 26 MB、授权有限制，不随仓库分发，可用 `tools/pet/` 自行导出。没有帧时用原装头像和轻动效。

## 依赖

- **DSH 全版本兼容**：支持 **0.2.1-rc.2+、0.2.2-rc.1+、0.3.0-rc.1+、0.4.0-rc.1+**（`package.json` 的 `engines.dsh`；含 `@deepseek-ai/cordis` ^4.0.4），并逐个在真实宿主包上验证了 **14 个版本**：
  - `0.2.1-rc.2 / rc.3 / rc.4 / rc.5`（Cordis 4.0.5）
  - `0.2.2-rc.1 / rc.2 / rc.3 / rc.4 / rc.5`（Cordis 4.1.0）
- `0.3.0-rc.1 / rc.2`（Cordis 4.2.0）、`rc.3 / rc.4`（Cordis 4.2.1）
- `0.4.0-rc.1`（Cordis 4.3.0）
  - 更早的 DSH（早于 `0.2.1-rc.2`）不在 `dsh-world` 支持范围，本插件也不承诺支持。
- 同一进程里的 **dsh-world 0.9.2**（含 `dsh-world-core@0.9.2`；也兼容 0.9.x / 0.8.11 系列，手机状态/控制等能力取决于所用 World 版本与开关）。World 配置里需要开启本地桥：`bridge: true`。
- **宿主鉴权按 DSH 版本自动切换**：DSH `0.3.0-rc.1` 起，宿主默认 `required`，插件会在 `connection.authentication` 可用时自动注册一个只认内存随机秘密的内部 provider，并创建一个归属本插件作用域的 Peer，只给插件发往 dsh-world 的上游请求附带对应请求头。不需要把 DSH 改成 `anonymous`，也不会读取桌面浏览器 Cookie/令牌；`/diag` 里的 `hostAuth` 为 `peer`。`0.2.1` / `0.2.2` 没有 `connection.authentication`，保持原来的直连方式（`/diag` 为 `direct`）。详见 [兼容性 issue #1](https://github.com/lin12318nnn/dsh-an-shore/issues/1)。
- Node.js ≥ 22.16.0。
- 可选 `sharp`：手机发图缩略图；没装时退回原图。
- 可选 `cloudflared`：只有配置 `tunnel: cloudflare` 才用到，默认关闭。
- 可选 **EasyTier v2.7.2**（LGPL-3.0）：**Windows x64 运行时已内置在 npm 包的 `assets/shore/easytier/`，装好即用、不用另下**；其他平台可把 `easytier-core`、`easytier-cli` 放到 `$DSH_HOME/an-shore-host/easytier/`（或用 `AN_SHORE_RUNTIME` 指定目录）。

## 安装

从 npm 安装或打包（当前 `0.12.1`；[npm 页面](https://www.npmjs.com/package/dsh-an-shore)）：

```sh
npm install dsh-an-shore@0.12.1
# 或者只取安装包
npm pack dsh-an-shore@0.12.1
```

也可以从源码打包：

```sh
git clone https://github.com/lin12318nnn/dsh-an-shore.git
cd dsh-an-shore
npm pack
# 得到 dsh-an-shore-0.12.1.tgz
```

把 tgz 装进运行 dsh-world 的 DSH profile（插件管理器本地安装，或按 DSH 的本地插件方式加进 `package.json` 的依赖与 `dsh.profile.bundles`，然后安装依赖并**完全重启 DSH**）。本仓库的 `cordis.patch.yml` 已声明插件入口：

```yaml
- insert:
    - id: dsh-an-shore
      name: dsh-an-shore
```

同一个 profile 只装一份 `dsh-an-shore`；不要和 World 里旧的内置/独立岸插件同时启用。

**安装后三步**：① 配置里填 `port`（如 `8899`）和 `secret`（至少 16 位随机口令），`host: 0.0.0.0`；② 完全重启 DSH；③ 电脑浏览器打开 `http://<电脑IP>:8899/an/<secret>/pair` 出配对二维码，手机「岸·潮生」扫码即可。**Windows x64 不用另外下载 EasyTier**（npm 包里已带）；手机端 APK 见 GitHub Release 附件。

## 配置

在 profile 的 `cordis.patch.yml` 里按 id 覆盖配置：

```yaml
- id: dsh-an-shore
  name: dsh-an-shore
  config:
    worldId: default             # 默认连接的世界
    worldIds: []                 # 额外可切换的世界；空 = 只连 worldId
    host: 0.0.0.0                # 手机要连就填 0.0.0.0 或电脑局域网 IP；只用本机时 127.0.0.1
    port: 8899                   # 0 = 关闭
    secret: '换成至少 16 位随机口令' # 只能用字母、数字、下划线、连字符
    allowRemoteManagement: false # 允许持有口令的人管理世界/设置；只读则保持 false
    busyAfterSec: 180            # 多久没回就标「她在忙」
    replyTimeoutSec: 600         # 一次回复的最长等待秒数
    tunnel: ''                   # 默认关闭；只用可信局域网时留空
    cloudflaredPath: ''          # 可选，cloudflared 可执行文件路径
    publicBase: ''               # 挂在反向代理/第三入口后面时的对外根地址；留空按请求头推断
    shoreHost: true              # 在本插件进程里托管岸桥（EasyTier 核心 + 配对二维码）；没放核心文件时自动不启用
    classicUI: false             # true = 经典界面（附件 / 连发合并 / 检查更新 / 花园 / 旧版手账等）
    pageTitle: '岸'              # 经典界面页头名字
    shoreLibrary: false          # 经典界面：允许已授权 World 分享生活资料/记忆/用量/模型管理
    shoreControl: false          # 经典界面：允许本进程明确启用的 World 手机管理（需口令）
```

`port` 为有效端口且 `secret` 合法才启动监听；默认 `port: 0` 不开。修改 `index.js` 或配置后需**完整重启 DSH**（代理和插件都在 DSH 启动时组装，只改文件不重启看到的是 404 或旧地址），再刷新手机页（改变了 `index.js` 引用的页面文件时，页面按 mtime 重新读取；但浏览器可能缓存在 WebView 里，重开页面更稳妥）。

手机地址形如：

```text
http://<电脑局域网 IP>:8899/an/<secret>/chat
```

多世界时默认打开 `worldId`，在页面顶栏切换；也可显式带 `?world=<id>`。只有配置里列出的世界能访问，非法或已移除的世界 id 会退回默认世界。

### 挂在反向代理 / 第三入口后面

岸可以挂在反向代理或其他插件的入口后面（例如让一个代理把 `/an/` 开头的请求按原路径转给 `127.0.0.1:8899`），手机只记一个入口就行。要求只有一条：**保留 `/an/<secret>/` 前缀、原路径转发、不裁剪路径**；能把 `Host` 或 `X-Forwarded-*` 透传更好。

- 自报地址按 `publicBase` 配置 → `X-Forwarded-Host`（配合 `X-Forwarded-Proto` / `X-Forwarded-Port`）→ 请求的 `Host` → 本机监听口的顺序取：`/health` 的 `port` / `origin`、`/settings` 的 `urls[0]`、`/diag` 的 `listen` / `urls[0]` 都会是对外能用的那条；`/diag.bind` 永远是本机实际绑的地址。
- 反代改写了 `Host` 又没带 `X-Forwarded-*` 时，配 `publicBase`（对外根地址，如 `http://10.166.166.1:3081`，也可带路径前缀如 `https://example.com/prefix`），它优先于所有请求头；不能带 `?` 或 `#`，非法值会忽略并记一条警告。
- 这些只影响「岸告诉别人自己在哪里」，不影响监听和口令校验（`base` 仍由 `secret` 算出，转发不改路径就不会出问题）。

## 接口

页面和脚本使用的入口都在 `/an/<secret>/` 下（完整地址含口令，是访问凭据）：

| 方法 | 路径 | 用途 |
| --- | --- | --- |
| GET | `/chat` | 手机聊天页（设置也在页面里） |
| GET | `/health` | 页面检查在线 |
| POST | `/say` | 递一句话 `{text}` → `{id}`；每世界一个队列 |
| GET | `/result?id=` | 查询回复：`pending` / `done` / `error` |
| POST | `/queue/cancel?id=` | 取消尚未递进 World 的消息 |
| GET/POST | `/settings` | 读取或修改运行设置 |
| POST | `/tunnel` | 重启隧道 |
| GET | `/diag` | 诊断（含桥接、隧道、低画质补丁状态；勿公开） |
| GET/POST | `/w/<rest>` | 按白名单反代 dsh-world 页面/接口到手机 |
| GET | `/pair` | 电脑端配对二维码页：二维码、状态、重连核心、重新生成配对码、复制配对码 |
| GET | `/link/status` | 岸桥连接状态（只读、不含口令；未装运行时返回 `available:false`） |
| GET | `/link/pairing` | 配对 payload + GIF 二维码 data URL（含口令，走 `/an/<secret>/` 口令路径） |
| POST | `/link/reconnect` `/link/regenerate` `/link/peers` | 岸桥写操作，需 `content-type: application/json` 与 `x-dsh-world: 1` |

运行时设置保存在 `$DSH_HOME/an-shore-settings.json`；收到的照片、文件在 `$DSH_HOME/an-shore-photos/`、`$DSH_HOME/an-shore-files/`。更多路径见源码。

## 安全与边界

- **完整地址就是口令**。拿到地址的人可访问配置里所有 `worldIds` 的已开放页面/消息；不要把含口令的链接公开、发到群里或贴到公网。日志会把 `/an/<secret>` 的面包屑打码，但 `/diag` 等诊断不要截图外传。
- 默认只监听 `127.0.0.1` 或关闭；手机连接请设置长随机口令并把 `host` 设为局域网地址/`0.0.0.0`，只在自己信任的局域网使用。HTTP 不加密。
- `allowRemoteManagement: true` 会授予持有口令的人更多控制（停止/恢复生活线、改设置等）；只在可信私有连接上开启。默认 `false` 时只能看页面状态和聊天。
- 宿主鉴权用的内部请求头由插件自己每次启动随机生成并只保存在内存里；手机入口有请求头白名单，不会把同名的手机入站头当成内部凭证。上游路径仍受本插件的 `WORLD_READ` / `WORLD_WRITE` 白名单限制。
- 需要跨网时可用 Tailscale / ZeroTier / WireGuard 等虚拟局域网，或显式配置 Cloudflare Quick Tunnel（`tunnel: cloudflare`），后者默认关闭；quick tunnel 的 TLS 在 Cloudflare 边缘终止，并非常规端到端私有网络，地址每次会变。
- 页面和 picture/文件接口随 World 版本而变；本仓库不替 World 做权限判断，所有 World 侧授权仍由 dsh-world 控制。
- 手机拿到的 `/w/console/snapshot` 会先移除 World 快照里的 `cfc` 私有状态；独立安装和内置管理入口使用同一规则，页面本身也不读取该字段。
- 未进行完整安全审计，也未在真机、真实模型或真实公网环境验收；见「验证范围」。
- 岸桥的状态口 `:18890` 只提供只读的 `GET /status`（不含口令，供手机页面做连接体检），**没有能重启核心的写接口**；重连/重新生成/改共享节点只在 `/an/<secret>/link/*` 下，并校验 `x-dsh-world: 1` 与 `application/json`。运行时配置在 `$DSH_HOME/an-shore-host/config.json`。

## 资源与许可

- 本仓库源码与页面为 MIT（见 [LICENSE](LICENSE)）。
- 前端 `web/companion-licenses.txt` 记录形象组件所用的第三方库许可；`tools/companion/` 是源码工具（esbuild / three / @pixiv/three-vrm / fflate），其打包输出 `web/companion-kit.js`（已随仓库的 `web/` 分发，镜像里才带）与示例形象 `web/bobo.glb` 一起让「衣橱 / 更换形象」可用；再发布时请连同这两个文件一起更新。
- `web/avatar-*.png` 为页面自带头像图；`web/atlas.json` **不自带**：画册默认用占位海景；可通过页面「更多」导入自己有权使用的 `.anart` 画册资源。本仓库没有外部 CDN。
- 可选小人的动画帧来自 `dsh-pet`（作者 PC2005-cloud，素材禁止商用、公开二创须署名），帧文件不进仓库；装好 `dsh-pet` 后运行：

  ```sh
  node tools/pet/prep-src.cjs        # 从 dsh-pet 原片裁出 264x314 带 alpha 的源
  node tools/pet/export-frames.cjs   # 导出透明 WebP 到 web/pet/<动作>/
  ```

  默认从 `$DSH_HOME/profiles/desktop/node_modules/dsh-pet/assets/webm` 取原片，也可用 `DSH_PET_WEBM` 指定路径。
- 旧岸 0.10.2 的 `an-shore-garden` JSON 备份可导入本机手账（只导入手账四类正文、时间与编号；不导入评论、配图或星图批注）。

## 验证范围

本仓库自带回归测试：

```sh
npm test                   # 假宿主 / 本机 HTTP / 页面 JS 回归（33 项）
npm run test:dsh-matrix    # 真实 DSH 0.3.0-rc.1..rc.4 + 0.4.0-rc.1 宿主矩阵（10 项 × 5 版本）
```

`npm test` 使用本机 HTTP、假宿主和页面内的纯 JS/Vm，覆盖：口令/监听配置、家会话路由、多世界隔离、草稿/发件箱恢复、手账与分享、出游、状态条、思考卡与回复归属、低画质注入校验，以及 `engines.dsh` / 兼容版本表的完整性。反代/第三入口的自报地址（`X-Forwarded-*`、`Host`、`publicBase`、非法 `publicBase` 回落）由 `tests/an-public-origin.test.js` 的 4 项覆盖。当前 37 项通过（含 `an-public-origin.test.js` 的 4 项）。

### 真实 DSH 宿主矩阵（`npm run test:dsh-matrix`）

`tests/dsh-host-matrix.mjs` 会对 `0.3.0-rc.1`、`rc.2`（Cordis `4.2.0`）、`rc.3`、`rc.4`（Cordis `4.2.1`）与 `0.4.0-rc.1`（Cordis `4.3.0`）逐个安装该版本真实的 `@deepseek-ai/dsh-host-webserver`、`@deepseek-ai/dsh-client-connection`、`@deepseek-ai/dsh-scope` 与匹配的 `@deepseek-ai/cordis`，再把当前工作树 `npm pack` 后的 `dsh-an-shore` 安装包装进版本目录运行 `tests/dsh-host-matrix-runner.mjs`。缓存默认在 `.matrix/`（已 gitignore，可用 `DSH_MATRIX_DIR` 改位置），也可用 `DSH_MATRIX_ONLY=0.4.0-rc.1` 只跑一版。矩阵默认在缓存根目录安装可选依赖 `sharp`，因此 `/thumb` 也真实执行，不会跳过。

模拟 World 通过**一个挂载在 `/dsh-world/worlds/default` 的 required-auth 前缀路由**（`auth: 'required'`）响应所有上游请求，包括 `/bridge/say`（比真实 World 的 anonymous bridge 更严格）。未认证和伪造 `x-dsh-an-shore-host-peer` 的直连请求对四个基础端点都返回 401，且不会进入路由处理器。插件启动后只调用一次真实的 `connection.createPeer({ principal: { kind: 'owner' }, interactions: 'none' })`；矩阵通过原型观察点捕获该 Peer，并逐个上游请求断言路由处理器收到的就是同一个对象。每个上游请求还必须带插件自己的 `x-dsh-an-shore-host-peer`，且不能等于手机伪造值；手机发来的 `x-dsh-world-token`、`x-phone-only`、`cookie`、`authorization` 也不得出现在上游（`hand` 的 `x-dsh-world-token` 必须来自 `bridge.json`，不是手机头）。

每个版本 10 项检查，覆盖所有 `fetchWorld` 调用路径与 `proxyWorld` 关键端点：

1. 未认证/伪造内部头的直连请求在四个基础端点全部 401，处理器未被命中；
2. 插件经真实宿主注册了自己的单个 owner Peer，`/diag.hostAuth === 'peer'`；
3. `proxyWorld` → `GET /w/console/snapshot`：200，`name` / `budget.today.yuan` 正常，`cfc` 被移除，上游收到自有 Peer；
4. `proxyWorld` → `GET /w/console/photo?id=photo-1`：原样返回 PNG 字节，上游收到自有 Peer；
5. `proxyWorld` → `GET /w/room-lite/js/stage.js`：上游真实取 `/room/js/stage.js`，返回低画质替换后的脚本（`shadowMap=false` / `1024` / `samples: 0`），上游收到自有 Peer；
6. `GET /diag` → `probeRoomPatch` 取上游 `/room/js/stage.js`，`小屋低画质补丁` 检查通过，上游收到自有 Peer；
7. `POST /say` → `enqueue`/`pump` → `hand` → 上游 `POST /bridge/say`：返回 202，手递带 `bridge.json` 的 `x-dsh-world-token`、原文字与自有 Peer；
8. `GET /thumb?id=photo-1&w=320` → 上游 `GET /console/photo?id=photo-1`：经真实 `sharp` 输出 JPEG，上游收到自有 Peer；
9. `proxyWorld` → `POST /w/console/modules`（`allowRemoteManagement: true`）：保留 `x-dsh-world: 1` 与 JSON 请求体，上游收到自有 Peer；
10. `POST /w/bridge/say` 直接走手机代理必须 403，且没有任何上游请求。

本机实跑结果：**4/4 版本通过，每版 10 项检查，`thumb=covered`**。`npm test` 的假宿主回归仍保留原有 peer 鉴权、快照 `cfc` 移除、注销时撤回 provider 与释放 Peer 等断言，不重复替代真实宿主矩阵。

**其他版本兼容**：0.2.1-rc.2..rc.5、0.2.2-rc.1..rc.5、0.3.0-rc.1..rc.4 共 13 个在支持范围内的版本曾在 0.11.3 发布前逐个用真实宿主包验证基础快照/递话；其中 0.2.1 / 0.2.2 无 `connection.authentication`，走 `hostAuth=direct`；0.3.0 rc.1..rc.4 走 `hostAuth=peer`。`0.4.0-rc.1` 已用真实宿主包跑完整 10 项矩阵（Cordis 4.3.0，10/10 通过，`thumb=covered`）。另在 DSH `0.3.0-rc.4` 上接真实 `dsh-world-core@0.9.2` 的 `consoleRoute` 验证过直连 401、经岸代理 200。

未验证：真实 Android WebView、完整 DSH 桌面应用里的升级/安装流程、真实模型费用/时延、公网隧道、真机通知系统与多浏览器存储配额差异。宿主矩阵的 World 是本地假路由，但宿主 HTTP 服务、连接鉴权、Cordis 服务与插件安装包均为真实版本。

## 目录

```text
index.js            插件入口：HTTP 服务、路由、桥接转发、本机记录、多世界隔离
web/page.html       潮生手机页面模板
web/world.js        读 bridge.json 与健康检查
web/world-status.js 世界状态条
web/journal*.js     手账与分享
web/coast.js / post.js / tide.js / voyage-map.js / companion.js / portrait.js  页面交互、出游、衣橱、海景与形象
web/chat-tools.js   草稿、引用、收藏、搜索、导出
web/room-lite.js    小屋低画质注入补丁
web/avatar-*.png    头像状态图
tools/pet/          dsh-pet 帧导出工具（产物不进仓库）
tools/companion/    形象渲染源码与重建说明
tests/              Node 回归测试
```

## 相关链接

- [dsh-world 主仓库](https://github.com/chenkezhen480/dsh-world)
- 岸 APK 分发副本（仅安装包，不是本插件）：https://www.npmjs.com/package/an-shore-apk
