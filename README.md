# kdyzm · 个人多账号快递 Web 工作台

> 本项目 Fork 自开源项目 [zsdd2/kdyzm](https://github.com/zsdd2/kdyzm)（保留原 `LICENSE` 与原作者署名），面向**纯 Web / Docker 自托管**场景深度定制：移除 Android 端源码与手机设备绑定交互，补齐完整的 Web 包裹与取件码工作台，电脑和手机浏览器打开即用。

## 核心能力

- **三平台多账号统一聚合**：支持**淘宝 / 拼多多 / 京东**多个账号按「角色/分组」集中管理，卡片清晰标注平台与账号归属，彻底解决“不知道快递在哪个号里”。
- **纯 Web 完整操作闭环**：
  - **我的包裹首页**：待取件与送门口待确认置顶展示、大字取件码一键复制、标准化驿站与柜号标识、派送员电话提取。
  - **多维检索**：按角色、平台、具体账号、包裹状态（进行中 / 待取件 / 在途 / 待发货 / 已取件 / 已隐藏）筛选，并支持商品名 / 取件码 / 运单号 / 驿站全文搜索。
  - **轨迹与状态闭环**：查看完整物流时间轴、定向刷新单笔订单、一键采集全部账号、一键标记已取件 / 撤销 / 隐藏。
- **保留 Chrome Cookie 同步插件**：位于 `cookie-extension/`，支持在电脑浏览器登录各平台后一键安全同步 Cookie，也支持在 Web 后台手动粘贴 Cookie（全部 AES 加密落盘，仅存本机 SQLite）。
- **单容器轻量运行**：Node 24 + 内置 SQLite，无需 Redis 或外部数据库；默认关闭所有手机端设备配对与 APK 分发接口。

## Docker Compose 快速部署（适用于飞牛 NAS / Linux）

1. 下载 [compose.yaml](compose.yaml) 并启动：

```bash
mkdir -p kdyzm && cd kdyzm
curl -fL https://raw.githubusercontent.com/Richany/kdyzm/main/compose.yaml -o compose.yaml
docker compose up -d --pull always
```

2. 查看一次性初始化码：

```bash
docker compose logs kdyzm | grep KDYZM_SETUP_CODE
```

3. 浏览器打开 `http://<你的内网IP>:8787`，填入初始化码并设置管理员密码（12–128 位），**服务地址可留空**直接进入 Web 工作台。

> 安全提示：不要将明文 `8787` 端口直接暴露到公网；如需外网访问或搭配 Chrome 插件远程同步，请通过反代配置 HTTPS。

## 本地模拟数据预览（无需登录真实平台）

```bash
npm ci
npm run fixture
```

启动后按终端输出的 `Web Console` 地址与 `Admin token` 登录即可体验淘宝/拼多多/京东多账号演示包裹。

## 许可证与致谢

- 上游原项目：[zsdd2/kdyzm](https://github.com/zsdd2/kdyzm)
- 许可证：参见根目录 [LICENSE](LICENSE) 与 [licenses/](licenses/)
