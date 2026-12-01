# kdyzm v2 · 纯净重构版多平台快递取件 Web 看板

> **致谢与来源声明（Fork 说明）**
> 本项目 Fork 自 **[zsdd2/kdyzm](https://github.com/zsdd2/kdyzm)**，完整保留原项目 [LICENSE](LICENSE) 与 [licenses/](licenses/) 版权声明，并在 `rewrite/v2` 分支完成全栈纯净重写。

---

## 核心特性

1. **免互踢聚合为主 + 电商补全商品名**：
   - **主力聚合**：菜鸟、丰巢（原生 RSA+MD5 短信登录）、小米快递聚合（多收件手机号 + STS 自动续期）；
   - **电商补充**：淘宝（支持一键复用给菜鸟）、京东（过滤外卖/秒送）、拼多多（小号持久化 Profile + 关联大号手机号读取多多驿站）。
   - **跨平台去重合并**：自动识别完整单号与淘宝打码单号（如 `YT12*******5678`），同一包裹仅显示一张统一卡片——兼备电商商品名/缩略图与聚合大号取件码/驿站。
2. **极速三轨登录体验**：
   - **淘宝 / 菜鸟原生扫码**（纯 HTTP MTOP 扫码，免开浏览器）；
   - **丰巢原生短信验证码登录**；
   - **WebSocket + CDP `Page.startScreencast`（~20FPS）** 实时远程浏览器，支持流畅拖拽验证码滑块；
   - **桌面浏览器书签一键同步**（Bookmarklet），零扩展直传 Cookie。
3. **取件身份码 & 到件/掉线即时推送**：
   - 首页支持**菜鸟 / 拼多多 / 京东**取件身份码与全屏横屏扫码；
   - 接入 **Bark** 与 **Webhook（企业微信 / 飞书 / 钉钉 / Server酱 / PushPlus / 自定义 JSON）**，到件、出码、**账号失效**即时告警并持久化去重；
   - 支持**短信智能解析**与**免登录免费 MTOP 单号轨迹查询**；多端 **SSE 实时同步**。
4. **v1 → v2 零丢失平滑升级**：
   - 启动自动先备份旧 `pickcode.db` 到 `/data/backups/`，100% 兼容现有 `service-config.json` 与 `AES-256-GCM` 密文凭据，保留所有账号与已取件状态。

---

## Docker Compose 快速部署

```bash
docker compose up -d --pull always
```

首次部署查看初始化 Setup Code：

```bash
docker compose logs kdyzm | grep KDYZM_SETUP_CODE
```

浏览器打开 `http://<NAS_IP>:8787` 完成初始化或登录即可使用。

## 开发与测试

```bash
npm ci
npm test
npm audit --omit=dev --audit-level=high
```
