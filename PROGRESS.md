# 开发进度（PROGRESS）

## 项目定位
- 仓库：`Richany/kdyzm`（公开 Fork 自 `zsdd2/kdyzm`，保留原 `LICENSE` 与原作者署名）
- 目标：改造成**纯 Web + Docker** 的多账号快递聚合工作台（淘宝 / 拼多多 / 京东），去除 Android App 与手机设备绑定交互，补齐 Web 端查看、筛选、复制取件码、查轨迹和标记取件的完整闭环。

## 已完成
- [x] Fork 上游 `zsdd2/kdyzm` 至 `Richany/kdyzm`，本地目录 `~/Projects/kdyzm`，开发分支 `feat/web-only`。
- [x] 移除 `app-source/`、`app-updates`、`src/app-updates.mjs`、`scripts/app-release.mjs`、`scripts/bundle-app-update.mjs` 及纯移动端测试。
- [x] 后端 `src/store.mjs`、`src/service.mjs`、`src/main.mjs` 改造：
  - 生产入口默认 `enableDeviceApi: false`，彻底禁用手机端设备配对、App 快照与 APK 更新路由。
  - 新增纯管理员 Web API：`/v1/admin/parcels`、`/v1/admin/shipments/:id/logistics`、`/v1/admin/operations`、`/v1/admin/accounts/sync`、`/v1/admin/orders/:id/refresh`。
  - CSP `img-src` 精准放行淘宝/京东/拼多多商品缩略图域名。
- [x] 前端 Web 界面改造（`public/index.html`、`public/admin.js`、`public/parcels-web.js`、`public/parcels-web.css`）：
  - 移除「设备管理」菜单、App 绑定二维码弹窗及局域网 App 配置项。
  - 新增默认首页「我的包裹」，支持多账号归属展示、多维筛选、全文搜索、大字取件码复制、物流轨迹抽屉、标记已取/撤销/隐藏、一键全账号采集，支持手机浏览器自适应。
  - 完整保留「账号管理」（含 Chrome Cookie 同步插件授权）与「服务设置」（站点管理、物流规则、取件自动监测、只读诊断 API）。
- [x] 更新 `Dockerfile`、`compose.yaml`、`.github/workflows/container.yml`、`scripts/docker-smoke.mjs`、`scripts/fixture.mjs`、`README.md` 与单元测试。

## 待办 / 下一步
- [ ] 待 PR 在 GitHub Actions CI 验绿并合并至 `main` 后，拉取 `ghcr.io/richany/kdyzm:latest` 部署到飞牛 NAS（需用户明确授权后再操作 `ark`）。
- [ ] 如后续需要，可评估放宽内网 HTTP 场景下的 Chrome 插件配对体验，或新增微信/飞书/Bark 到件推送通知。
