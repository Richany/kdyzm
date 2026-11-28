# kdyzm · 个人多账号快递 Web 工作台（二次开发版）

> **致谢与来源声明（Fork 说明）**
> 本项目基于开源项目 **[zsdd2/kdyzm](https://github.com/zsdd2/kdyzm)** 进行 Fork 与二次开发，完整保留原项目 [LICENSE](LICENSE)、[licenses/](licenses/) 及原作者署名。淘宝 / 拼多多 / 京东订单采集器、物流轨迹与取件码解析、站点标准化、Chrome Cookie 同步插件以及底层加密存储引擎均源自上游项目，特此致谢。

---

## 为什么要做这次二改？

上游原版 `zsdd2/kdyzm` 的设计架构是「Docker 后端配置台 + Android 配套 App」：网页端只管配置，查快递依赖 Android App，且需要手动复制 Cookie 或配置 Chrome 插件、每次刷新页面还会掉登录。

本二改版专为 **无安卓手机、且在淘宝 / 拼多多 / 京东拥有多个账号、希望纯靠浏览器 + NAS/Docker 轻松管理快递** 的个人用户定制：

1. **彻底去安卓化**：移除 `app-source/`（Android/UniApp 源码）、APK 分发脚本、手机设备配对接口与前端「设备管理」。
2. **补齐完整纯 Web 包裹工作台（「我的包裹」首页）**：卡片明确标出 **平台（淘 / 拼 / 京）+ 角色·账号名**，支持按角色/平台/账号筛选、全文搜索、大字取件码一键复制、物流轨迹抽屉、标记已取/撤销/隐藏，适配电脑与手机浏览器。
3. **内置 Playwright 网页交互登录（告别手动抠 Cookie 与第三方插件）**：
   - 在「账号管理」点击 **「🌐 网页登录添加账号」**，服务端在隔离浏览器中打开淘宝 / 拼多多 / 京东官方登录页；
   - **拼多多**自动使用 Android 移动端 UA 与触控交互并直达手机验证码登录页；**淘宝 / 京东**使用宽屏完整桌面视口呈现清晰未裁切的 App 二维码与短信登录面板，并支持 `适应窗口 / 125% / 150%` 缩放；
   - 登录成功瞬间自动提取加密保存 Cookie 并立即关闭浏览器释放内存；同时彻底移除了网页端冗余的 Chrome 远程 Cookie 同步插件入口，保留手动粘贴 Cookie 作为纯文本备选。
4. **更顺手的登录与免登体验**：
   - **默认 `AUTH_MODE=readonly`**：打开网页直接免登录看「我的包裹」、复制取件码、查轨迹、标记已取；进入「账号管理 / 服务设置」才验证管理员身份。
   - **30 天持久化 `HttpOnly` Cookie 会话**：登录一次 30 天免重登，刷新页面或重启容器都不掉线。
   - **标准用户名 + 密码表单**：原生兼容 iOS 钥匙链、Safari 与浏览器密码管理器自动填充。
   - **三种模式随时切换**：通过 `compose.yaml` 的 `AUTH_MODE` 环境变量可选 `readonly`（默认，前台免登后台鉴权）、`none`（纯内网完全免登）、`full`（全站需登）。

---

## Docker Compose 快速部署（适用于飞牛 NAS / Linux）

单容器运行（Node 24 + 内置 SQLite + Debian Chromium），支持 `linux/amd64` 与 `linux/arm64`，无需 Redis 或外部数据库。

1. 下载 [compose.yaml](compose.yaml) 并启动：

```bash
mkdir -p kdyzm && cd kdyzm
curl -fL https://raw.githubusercontent.com/Richany/kdyzm/main/compose.yaml -o compose.yaml
docker compose up -d --pull always
```

2. 查看一次性初始化码（仅首次进入「账号管理 / 服务设置」时需要；如果设置了 `AUTH_MODE=none` 则完全跳过）：

```bash
docker compose logs kdyzm | grep KDYZM_SETUP_CODE
```

3. 浏览器打开 `http://<你的内网IP>:8787`：
   - 首页直接展示 **「我的包裹」**；
   - 点击左侧 **「账号管理」** 完成首次初始化（设置用户名与密码，支持 iOS 钥匙链保存），然后点 **「🌐 网页登录添加账号」** 即可直接登录绑定多个淘宝 / 拼多多 / 京东小号！

---

## 安全与隐私说明

- **不对外传输凭据**：所有电商 Cookie 使用 AES-GCM 加密保存在容器 `/data` 数据卷内，密钥自动生成并以 `0600` 权限落盘，接口与网页永不回显明文 Cookie。
- **内网使用建议**：默认设计为家庭/局域网自用。**请勿将明文 `8787` 端口直接暴露到公网**；如需远程外网访问，请通过 Tailscale / WireGuard 组网或带 HTTPS 证书的反向代理。
- **容器最小权限**：镜像非 root 运行，Compose 配置启用 `read_only: true`、`cap_drop: ALL`、`no-new-privileges: true`；网页登录仅在操作时临时启动隔离 Chromium，登完自动关闭释放内存。

---

## 本地模拟数据预览

```bash
npm ci
npm run fixture
```

打开 `http://127.0.0.1:8787` 即可免登预览多账号演示包裹（如需测试后台登录，用户名 `admin`，密码为终端输出的 `Admin token`）。

## 许可证

- 原项目许可证：[LICENSE](LICENSE) 与 [licenses/](licenses/)
- 上游仓库：[zsdd2/kdyzm](https://github.com/zsdd2/kdyzm)
