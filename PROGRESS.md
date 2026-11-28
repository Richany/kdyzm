# 开发进度（PROGRESS）

## 项目定位
- 仓库：`Richany/kdyzm`（公开 Fork 自 `zsdd2/kdyzm`，保留原 `LICENSE` 与原作者署名）
- 目标：纯 Web + Docker 多账号快递聚合工作台（淘宝 / 拼多多 / 京东），无安卓依赖，内置网页交互登录。

## 已完成
- [x] v1（PR #1 已合并）：移除 Android/UniApp 源码与设备绑定耦合，补齐「我的包裹」纯 Web 工作台与管理 API，打通 GHCR 自动构建。
- [x] v2（PR #2 已合并）：
  - 认证升级：支持 `AUTH_MODE` 三模式（默认 `readonly` 看包裹免登改配置需登 / `none` 纯内网全免登 / `full` 全站登录）；标准用户名+密码表单原生适配 iOS 钥匙链；30 天持久化 `HttpOnly` HMAC 签名 Cookie 会话（刷新与重启容器不掉线，改密码自动失效旧会话）。
  - 网页交互登录：新增 `src/browser-login.mjs` + `public/browser-login.js`，基于 `playwright-core` + Debian Chromium（支持 amd64/arm64）实现淘宝 / 拼多多 / 京东远程官方登录页交互（点击、输手机号验证码、滑块拖拽、扫码），登录成功自动抓取加密入库并立即释放浏览器内存。
  - 容器与测试：更新 `Dockerfile`（集成 `chromium` + `fonts-wqy-zenhei`）、`compose.yaml`（`shm_size: 256m` + `AUTH_MODE=readonly`）、`scripts/docker-smoke.mjs` 及 `test/browser-login-and-auth.test.mjs`。
- [x] v3（PR #3 已合并）：
  - 根治网页登录限流报错：为 `/v1/admin/browser-login/*` 拆分独立高频限流器（1200 次/分钟），且 `/input` 响应直接附带最新画面帧，彻底解决拼多多点击/轮询触发 `429 请求过于频繁` 的问题。
  - 拼多多移动端深度适配：切换 `mobile.yangkeduo.com/orders.html` + Android Mobile UA + `390×580` 视口 + `touchscreen.tap` 真触控点击 + 启动自动点开「手机登录」，实测 1400×900 视口零裁剪且可直接输入手机号激活「发送验证码」。
  - 淘宝与京东宽屏适配与缩放：切换 `1080×720` 桌面完整视口 + 自适应宽弹窗（`960px`）+ `适应窗口 / 125% / 150%` 缩放与直接键盘打字，实测淘宝/京东二维码与短信登录完整无裁切、零控制台与 CSP 报错。
  - 清理前端冗余入口：移除 Web 界面中全部 Chrome 插件远程 Cookie 同步按钮与弹窗。
- [x] v3.1（PR #4 已合并）：
  - 拼多多交互全面升级：前端新增输入队列与连打合并（彻底杜绝键盘输入/点击丢失），远程页面注入聚焦蓝色高亮与「同意」文字点击穿透至 `.agreement-icon`，并在弹窗下方提供拼多多原生手机号+验证码快捷登录区（自动勾选协议并支持 iOS 短信验证码填充），同时保留画面拖拽滑块与直接点击。
  - 登录表单不再预填用户名：移除 `#login-username` / `#setup-username` 默认 `value="admin"` 与自动回填，未登录时 `/v1/web/session` 不再返回用户名，用户名与密码均完全留空由用户亲自输入。
- [x] v3.2（分支 `fix/pdd-chromium156-dom-click`）：
  - 根治 Debian Bookworm Chromium 156 容器内拼多多点击永久卡死问题：移除 `page.touchscreen.tap()`（在 Chromium 156 下会永久挂起 CDP），拼多多改用 DOM 原生 `.focus()` / `.click()` + `fill({ force: true })`，绕开 Chromium 156 触控死锁与拼多多吞 `mouse.click()`，已在 `ark` 实机容器端到端验证通过（点击+输入+勾同意 <1s、发验证码正常触发）。
  - 将 `#bl-status` 状态提示移至远程画面正上方，异常信息不再被挤到弹窗底部折行外。

## 下一步
- [ ] 待 PR #5 云端 CI 验绿后合并，并监测 `main` 分支双架构镜像（`amd64` / `arm64`）发布完成，确保 GitHub 与 `ark` 本地镜像完全一致。
