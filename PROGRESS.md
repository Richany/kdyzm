# 开发进度（PROGRESS）

## 当前目标
- 仓库：`Richany/kdyzm`（基于 `zsdd2/kdyzm` 重构重写，保留原 [LICENSE](LICENSE) 与 [licenses/](licenses/)）
- 分支：`rewrite/v2`（同时保留 `backup/v4-patch` 作为 v4 实测采集代码快照）

## v2 纯净重写已完成
- [x] **Step 0**：快照 v4 代码至 `backup/v4-patch`，基于 `main` 创建 `rewrite/v2`，移除旧版 `cookie-extension` / Android 耦合遗留，引入 `ws`（`npm audit` 0 高危漏洞）。
- [x] **Step 1**：新建 `src/core/` 纯领域核心层（零 I/O，全单元测试）：模型清洗、快递归一化、跨平台与打码单号去重合并引擎、只进不退状态机、纯本地取件短信解析、分档保活决策与驿站别名归一化。
- [x] **Step 2**：新建 `src/store/`：100% 兼容 `service-config.json` 与 `AES-256-GCM` 密文，启动自动备份旧库并执行 `v1 -> v2` 无损迁移（账号密文、包裹、已取状态零丢失），支持 JSON 备份导出/导入。
- [x] **Step 3**：移植并重构 6 平台采集与保活（菜鸟/丰巢/小米STS自动续期/淘宝/京东双探/拼多多持久化Profile）、3 平台取件身份码（菜鸟/拼多多/京东）、免费 MTOP 单号查轨迹。
- [x] **Step 4**：实现淘宝/菜鸟纯 HTTP 原生扫码、WebSocket + CDP ~20FPS 实时远程浏览器（兼容 Debian Chromium 156）、桌面书签一键同步（Bookmarklet）。
- [x] **Step 5**：实现自适应调度器 + 分档保活、`Bark` / `Webhook`（企微/飞书/钉钉/Server酱/PushPlus）去重推送、SSE 实时广播与零构建极简 Mobile + Desktop Web UI。

- [x] **Step 6**：全量自动化测试通过（`npm test` 16/16 全绿）、`npm audit --omit=dev --audit-level=high` 0 高危、PII 静态扫描清洁、本地桌面（`1440×900`）+ 手机（`390×844`）Browser QA 验收通过。
- [x] **Step 7**：已在内网 NAS 完整备份数据后部署 `kdyzm:v2-local`（独立测试覆盖，原 `compose.yaml` 未改动）：
  - 启动自动备份旧库并无损迁移现有账号与包裹记录，`AES-256-GCM` 密文零错误解密；
  - 实机非破坏验证通过：淘宝/菜鸟心跳与实时包裹/身份码接口正常、纯 HTTP 淘宝/菜鸟扫码生成正常、无登录 MTOP 公共单号查询正常、容器内 Debian Chromium 156 + CDP Screencast 首帧正常；
  - 在线浏览器只读 QA（`1440×900` & `390×844`）0 JS 错误、0 失败请求、0 横向溢出；
  - **已进入发布流程：推送 `rewrite/v2` 并通过 PR + CI 合并至 `main`。**

- [x] **Step 8（v5.0.0 升级 + 全量 Bug 审计修复与验收）**：
  - 按用户要求将应用版本统一由 `4.0.0` 升级至 **`5.0.0`**（`package.json`、`package-lock.json`、`Dockerfile`、`server.mjs`、Web UI 默认版本及单测/烟测）。
  - 全量审计并修复后端/安全/CI/前端 Bug：
    1. 身份码接口与缓存剥离 `refreshedCookie`（仅落库旋转，不返回响应体）；
    2. 通知渠道存储时强制校验 URL（拦截云元数据内网地址），列表摘要自动脱敏掩码；
    3. 静态资源目录边界使用 `sep` 前缀严格校验；`logout` 同步注销内存 Bearer Token；
    4. 修复 `scheduler.tick()` 在 `nextSyncAt === 0` 或失败退避期内的触发判断；
    5. 删除账号时清理对应持久化浏览器 Profile，远程浏览器启动失败与竞态关闭时兜底销毁进程；
    6. 修复书签同步口令在校验 Cookie 失败前被提前作废问题，并支持定向更新既有 `accountId`；
    7. 修复备份导入跨 ID 合并包裹时的 `picked` 状态保留；
    8. 修复 `scripts/docker-smoke.mjs` 测试账号 Cookie 格式，并在内网 NAS 实机容器环境下跑通 `managed` + `legacy` 双模式 CI 烟测；
    9. 前端修复搜索框输入失焦、`待处理`/`已取归档` 计数一致性、HTTP 内网环境下剪贴板降级复制、身份码标签切换竞态、SSE 触发设置页重置、远程浏览器弹窗竞态与快捷键拦截等体验问题。
  - 回归验证：`npm test` **18/18 全绿**、`npm audit --omit=dev --audit-level=high` 0 高危、CI 容器烟测全过、内网部署环境（`kdyzm:v5-local`）在线桌面与手机端浏览器只读 QA 5/5 全过、0 报错、0 横向溢出。
- [x] **Step 9（远程浏览器 CDN 放行与拼多多登录修复）**：
  - 根因：`src/auth/ws-screencast.mjs` 的 `page.route('**/*', ...)` 对所有子资源套用了页面主域名白名单，误拦截了拼多多 `static.pddpic.com` / `funimg.pddpic.com`（及京东 `360buyimg.com`、淘宝 `alicdn.com`、小米 `mi-img.com`）等官方静态 CDN，导致页面报“网络异常，切换网络重试”；同时补齐了反自动化特征注入、过期持久化 Profile 清理旧 Cookie 及弹窗重定向逻辑。
  - 改动：`src/auth/ws-screencast.mjs` 导出并启用 `isPrivateOrLocalHost` 与 `shouldAllowBrowserRequest`（仅对主文档导航限制 `allowedHosts`，子资源放行公网 HTTPS CDN 并继续拦截内网/回环/元数据/非 HTTPS 的 SSRF 目标）；`test/api-and-auth.test.mjs` 新增对应回归单测。
  - 验证：`npm test` **19/19 全绿**；重新构建并部署 `kdyzm:v5-local` 至内网 NAS，容器内实测 WS 二进制截图帧（3 帧）与拼多多/京东/淘宝登录页均正常渲染（拼多多已正常显示“手机登录 / 发送验证码 / 同意服务协议与隐私政策”，不再出现“网络异常”）。
- [x] **Step 10（拼多多 40001 误判掉线、轨迹参数及 Profile 锁释放顺序修复）**：
  - 根因：`src/providers/pdd.mjs` 的 `fetchPddStationTrack` 漏传拼多多轨迹接口必需的 `query_type: 1` 与 `source_type` 参数，且降级路径误写为 `/api/express_trackbox/shipping/track`（正确为 `/api/express/shipping/track`）；同时 `checkPddErrorCode` 把 `HTTP 200` + `error_code: "40001"`（“查询的轨迹信息不存在”）一刀切判成 `ACCOUNT_EXPIRED`，导致刚登录成功并已拉到驿站清单的账号瞬间被标成掉线；此外 `src/auth/ws-screencast.mjs` 的 `finalizeLogin` 在未关闭 Chromium 释放持久化 Profile 锁前即触发 `onAccountSaved` 同步，存在 `SingletonLock` 竞争风险。
  - 改动：`src/providers/pdd.mjs` 补齐 `query_type: 1` / `source_type`、`shipping.traces` 兼容与正确降级路径，并仅对非“轨迹不存在”业务提示的 `40001` 判定失效；`src/auth/ws-screencast.mjs` 改为在关闭 `cdp` 与浏览器上下文后再调用 `onAccountSaved`；`test/providers.test.mjs` 新增回归测试。
  - 验证：`npm test` **20/20 全绿**；重新构建并部署 `kdyzm:v5-local` 至内网 NAS，使用库内已保存凭证在容器内只读实测 `collectPddStation`，返回 `ok: true`、`parcelCount: 1`、`traceCount: 15`、`warnings: []`。
- [x] **Step 11（京东扫码 `http://passport.jd.com/relay/loginRelay` 中转放行修复）**：
  - 根因：京东扫码/短信登录确认后会经由 `http://passport.jd.com/relay/loginRelay`（纯 `http:` 协议）中转回跳；`src/auth/ws-screencast.mjs` 的 `shouldAllowBrowserRequest` 此前仅允许 `https:`，把该官方中转页拦截并导致 Chromium 显示 `ERR_FAILED`。
  - 改动：`src/auth/ws-screencast.mjs` 放行公网 `http:`/`https:` 请求（仍严格拦截回环、内网、云元数据 IP 及非 HTTP(S) 协议，并将 `jd.allowedHosts` 扩展至 `jdpay.com` / `jd.hk`）；`test/api-and-auth.test.mjs` 新增对应单测。
  - 验证：`npm test` **20/20 全绿**；重建并部署 `kdyzm:v5-local` 至内网 NAS，容器内实测 `http://passport.jd.com/relay/loginRelay` 不再被拦截并成功跳转（`HTTP 200`）。
- [x] **Step 12（小米快递聚合 `AES-128-CBC` 加解密、请求头与字段映射修复）**：
  - 根因：小米接口 `verca.xpa.assistant.miui.com` 仅 URL 路径使用 `AES-128-ECB`，POST Body 与响应 `data` 使用的是 `AES-128-CBC`（IV `0102030405060708`），且 `miPost` 误用 `Content-Type: text/plain; charset=utf-8`（引发 `HTTP 500`）并对 `serviceToken` 做了 URL 编码；同时 `wrapSignal` 缺失合法设备信号导致 `MISMATCH_PARAM`，且 `collectMi` 漏映射 `name` / `details` / `state` / `stateNum`。
  - 改动：`src/providers/mi.mjs` 新增 `miAesCbcEncrypt` / `miAesCbcDecrypt` 修复 Body 与响应 `data` 加解密，改用 `application/json` 与原始 Cookie，补齐 HyperOS/MIUI 信号与 `expressList` 字段兼容；`test/providers.test.mjs` 新增回归测试。
  - 验证：`npm test` **21/21 全绿**；重建并部署 `kdyzm:v5-local` 至内网 NAS，容器内只读实测 `collectMi` 返回 `ok: true`、`parcelCount: 8`（`arrived: 1, transit: 2, signed: 5`）、`hasCarriers: 8`、`traceTotal: 29`、`warnings: []`。
- [x] **Step 13（丰巢短信登录分片公钥、接口协议与微服务成功码修复）**：
  - 根因：丰巢 `/v1/account/secureCheckMobile` 返回 `code: 150100000, msg: "操作成功"`，携带分片公钥 `key1..key5` + `keyOrder` 与 `clientIp`（而非整段 `pubKey` / `ip`）；同时 `FENGCHAO_OP_CODE`、`type: '11'`、Android UA 及 POST query 传参均与真实协议不符，导致误报「丰巢手机号校验失败：操作成功」；此外待取查询接口返回 9 位业务成功码 `030100000`。
  - 改动：`src/providers/fengchao.mjs` 按 `keyOrder` 拼接分片公钥并读取 `clientIp`、`needSliderCode`，同步修正 `FENGCHAO_OP_CODE`、Android `User-Agent` 及 URL query 传参，并在 `isFcSuccess` 兼容 `/^\d{2}0100000$/` 成功码；`test/providers.test.mjs` 更新分片公钥、签名参数与 `030100000` 返回单测。
  - 验证：`npm test` **21/21 全绿**；重建并部署 `kdyzm:v5-local` 至内网 NAS，实机完成 6 大平台（菜鸟/丰巢/小米快递聚合/淘宝/京东/拼多多）全链路登录与同步验证，全部显示正常。
- [x] **Step 14（`v5.0.1` 京东登录态长效性与稳定性优化）**：
  - 根因：线上实测京东 PC 扫码 Cookie 约 8 小时后失效（`code: 3`），排查定位 3 点问题：(1) 远程登录用 `DESKTOP_UA` 而 `jd.mjs` 业务请求用 `MOBILE_UA`、身份码用 `ANDROID_MOBILE_UA`，设备指纹跨端分裂且漏传 `x-api-eid-token`；(2) 京东未开启持久化浏览器 Profile、未等待 `loginRelay` 跳回订单页即提前截断抓包且漏掉 `passport.jd.com` / `home.jd.com` / `m.jd.com` Cookie 域；(3) 京东跟随全局 15 分钟自适应频率高频轮询，且前端仍误导提示京东使用不支持 `HttpOnly thor` 的书签同步。
  - 改动：
    - `src/providers/jd.mjs`：全链路（订单采集、心跳、身份码）统一为 `DESKTOP_UA`，附带 `3AB9D23F7A4B3CSS`（`x-api-eid-token`）；`keepAliveJd` 改以轻量级 `passport.jd.com/loginservice.aspx` 为首选探活并仅在已鉴权时同步 `Set-Cookie`；新增 `recoverJdSession` 在失效前通过持久化浏览器尝试静默 SSO 续期；
    - `src/auth/ws-screencast.mjs` & `src/providers/browser-pool.mjs`：为京东开启 `persistentProfile`、`JD_COOKIE_URLS` 完整域采集、`clearCookies` 仅清理鉴权字段保留设备指纹、新增 `shouldDeferJdCapture` 等待跳转落地防截断，并增加交互式会话 Profile 互斥锁；
    - `src/core/keepalive-plan.mjs` & `src/app/scheduler.mjs`：新增 `accountSyncIntervalMinutes` 为京东设置独立降频周期（白天 60–90 分钟 / 夜间 3–6 小时）；
    - `public/modules/accounts-view.js` & 版本升级至 **`5.0.1`**：隐藏对京东无效的书签按钮，补充 `HttpOnly` 手动粘贴指引与远程短信登录建议。
- [x] **Step 15（`v5.0.2` 渠道临时停用、京东×小米跨单号自动合并与待取状态分类优化）**：
  - 根因：线上实测发现 3 类体验问题：(1) 前端账号卡片缺少临时停用开关，无法保留凭证暂停同步/掉线告警；(2) 小米快递聚合上报京东订单号（如 `3699...`）而京东渠道上报真实运单号（如 `JD027...`），导致同一快递裂成两张卡片；(3) 无取件码的京东服务站/驿站待取件在按驿站分组时因 `station` 为空误落入「在途 / 未分配驿站」，且部分极兔/中通网点揽收轨迹包含「已取件」被状态机误判为收件人 `signed`。
  - 改动：
    - `src/core/carrier.mjs` & `src/core/merge-engine.mjs` & `src/providers/{jd,mi,registry}.mjs`：引入 `altWaybills` 别名映射与 `preferPrimaryWaybill`（优先以 `JD...` 真实运单号为主单号），小米×京东任一先到均可双向无损合并；`Store.reconcileParcels()` 启动时自动幂等合并历史重复记录。
    - `src/core/station.mjs` & `src/core/status-engine.mjs` & `src/core/models.mjs`：区分快递员/网点揽收「已取件」（`transit`）与收件人取件，补充无取件码服务站/自提到达规则与保守轨迹驿站提取，剔除占位废话轨迹。
    - `src/store/db.mjs`、`src/api/server.mjs`、`public/{app.js,styles.css,modules/accounts-view.js,modules/parcels-view.js}`：补齐账号「停用/启用」按钮与停用后抑制红点/掉线横幅；前端修复无驿站 `arrived` 分组归类并按紧急度排序，新增独立「派送中」筛选标签，版本升级至 **`5.0.2`**。

## 验收与发布状态
- [x] 自动化测试（21/21）、依赖安全审计、CI 容器烟测、内网 NAS v5.0.0 六大平台全链路实机与浏览器验收全部完成。
- [x] 推送 `rewrite/v2` 至 `origin` 并通过 PR + GitHub Actions CI 合并至 `main`，发布正式 `ghcr.io/richany/kdyzm:latest` 镜像。
