# kdyzm · 个人多账号快递 Web 工作台（二次开发版）

> **致谢与来源声明（Fork 说明）**
> 本项目基于开源项目 **[zsdd2/kdyzm](https://github.com/zsdd2/kdyzm)** 进行 Fork 与二次开发，完整保留原项目 [LICENSE](LICENSE)、[licenses/](licenses/) 及原作者署名。淘宝 / 拼多多 / 京东订单采集器、物流轨迹与取件码解析、站点标准化、Chrome Cookie 同步插件以及底层加密存储引擎均源自上游项目，特此致谢。

---

## 为什么要做这次二改？

上游原版 `zsdd2/kdyzm` 的设计架构是「Docker 后端配置台 + Android 配套 App」：网页端原本只负责管理账号、站点规则和绑定手机，日常查快递、看取件码、查物流和标记已取件全部依赖 Android App。

本二改版专为 **没有 Android 手机、且在淘宝 / 拼多多 / 京东拥有多个账号、希望纯靠浏览器 + NAS/Docker 统一管理快递** 的个人用户定制，做了以下改动：

1. **彻底移除 Android 端与手机设备绑定耦合**
   - 删除 `app-source/`（Android / UniApp 源码）、APK 在线更新服务与发版打包脚本。
   - 生产入口默认关闭手机配对与设备同步接口（`enableDeviceApi: false`），不再暴露设备绑定端点。
   - Web 前端移除「设备管理」菜单、「整组授权」二维码弹窗以及原本为手机 App 准备的强制 HTTPS 地址限制，内网打开网页即可全功能使用。
2. **补齐完整的纯 Web 包裹工作台（默认首页「我的包裹」）**
   - **一眼定位包裹归属**：每张包裹卡片醒目标注 **平台（淘 / 拼 / 京）+ 角色·账号名**，解决账号太多找不到快递在哪下单的痛点。
   - **多维检索与筛选**：支持按角色、平台、具体账号、状态（进行中 / 待取件 / 在途 / 待发货 / 已取件 / 已隐藏）筛选，支持按商品名、取件码、运单号、驿站名、账号名全文搜索。
   - **日常取件与追踪闭环**：待取件与送门口待确认置顶展示、大字取件码一键复制、标准化驿站与柜号标牌、派送员电话提取、完整物流轨迹抽屉、单笔订单定向刷新、一键全账号采集、一键标记已取 / 撤销 / 隐藏，兼容电脑与手机浏览器自适应。
3. **完整保留上游核心优势**
   - 保留淘宝 / 拼多多 / 京东三平台采集引擎、定时错峰同步、站点管理、物流识别规则、取件自动监测与只读诊断 API。
   - 保留 `cookie-extension/` Chrome Cookie 同步插件，同时支持在 Web 后台直接手动粘贴 Cookie。

---

## Docker Compose 快速部署（适用于飞牛 NAS / Linux）

单容器运行（Node 24 + 内置 SQLite），无需 Redis 或外部数据库。

1. 下载 [compose.yaml](compose.yaml) 并启动：

```bash
mkdir -p kdyzm && cd kdyzm
curl -fL https://raw.githubusercontent.com/Richany/kdyzm/main/compose.yaml -o compose.yaml
docker compose up -d --pull always
```

2. 从容器日志获取一次性初始化码：

```bash
docker compose logs kdyzm | grep KDYZM_SETUP_CODE
```

3. 浏览器打开 `http://<你的内网IP>:8787`，填入初始化码并设置管理员密码（12–128 位）；**服务地址可直接留空**，初始化完成后即可进入「我的包裹」与「账号管理」。

> 如果拉取 `ghcr.io/richany/kdyzm:latest` 时遇到权限提示（如 GHCR 镜像默认私有），可在 GitHub Packages 设置将镜像改为 Public，或直接 `git clone https://github.com/Richany/kdyzm.git` 后本地 `docker build -t kdyzm-web .` 构建运行。

---

## 安全与隐私说明

- **不对外传输凭据**：所有电商 Cookie 使用 AES-GCM 加密保存在容器 `/data` 数据卷内，密钥自动生成并以 `0600` 权限落盘，接口与网页永不回显明文 Cookie。
- **内网使用建议**：默认设计为家庭/局域网自用。**请勿将明文 `8787` 端口直接暴露到公网**；如需远程外网访问或使用 Chrome 插件远程同步，请通过 Tailscale / WireGuard 组网或配置带 HTTPS 证书的反向代理。
- **容器最小权限**：镜像默认以非 root `node` 用户运行，Compose 配置启用了只读根文件系统（`read_only: true`）、`cap_drop: ALL` 与 `no-new-privileges: true`。

---

## 本地模拟数据预览（无需登录真实平台）

```bash
npm ci
npm run fixture
```

启动后打开终端输出的 `http://127.0.0.1:8787`，填入输出的 `Admin token` 即可体验淘宝 / 拼多多 / 京东多账号演示数据。

## 许可证

- 原项目许可证：[LICENSE](LICENSE) 与 [licenses/](licenses/)
- 上游仓库：[zsdd2/kdyzm](https://github.com/zsdd2/kdyzm)
