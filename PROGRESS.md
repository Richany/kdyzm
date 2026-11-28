# 开发进度（PROGRESS）

## 项目定位
- 仓库：`Richany/kdyzm`（公开 Fork 自 `zsdd2/kdyzm`，保留原 `LICENSE` 与原作者署名）
- 目标：纯 Web + Docker 多账号快递聚合工作台（淘宝 / 拼多多 / 京东），无安卓依赖，内置网页交互登录。

## 已完成
- [x] v1（PR #1 已合并）：移除 Android/UniApp 源码与设备绑定耦合，补齐「我的包裹」纯 Web 工作台与管理 API，打通 GHCR 自动构建。
- [x] v2（分支 `feat/browser-login-and-auth`）：
  - 认证升级：支持 `AUTH_MODE` 三模式（默认 `readonly` 看包裹免登改配置需登 / `none` 纯内网全免登 / `full` 全站登录）；标准用户名+密码表单原生适配 iOS 钥匙链；30 天持久化 `HttpOnly` HMAC 签名 Cookie 会话（刷新与重启容器不掉线，改密码自动失效旧会话）。
  - 网页交互登录：新增 `src/browser-login.mjs` + `public/browser-login.js`，基于 `playwright-core` + Debian Chromium（支持 amd64/arm64）实现淘宝 / 拼多多 / 京东远程官方登录页交互（点击、输手机号验证码、滑块拖拽、扫码），登录成功自动抓取加密入库并立即释放浏览器内存。
  - 容器与测试：更新 `Dockerfile`（集成 `chromium` + `fonts-wqy-zenhei`）、`compose.yaml`（`shm_size: 256m` + `AUTH_MODE=readonly`）、`scripts/docker-smoke.mjs` 及 `test/browser-login-and-auth.test.mjs`。

## 下一步
- [ ] 待 PR #2 云端 CI（含 Chromium 容器构建与冒烟测试）验绿后合并发布新版 `ghcr.io/richany/kdyzm:latest`。
- [ ] 在 NAS 拉取新镜像升级即可直接体验免登看包裹 + 网页登录绑定多账号。
