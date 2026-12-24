# 晴周期（shengli）

基于 **HBG-CycleEngine** 的智能生理期预测 Web / PWA 应用。后端采用零依赖 Node.js 服务，数据**持久化保存在服务器挂载卷 `./data/entries.json`** 中（自动原子写入 + `.bak` 备份），手机、平板、电脑打开同一地址即可看到同一份最新数据。

## 核心特性

- **服务器长效持久化 + 多端同步**：所有增删改查实时保存到服务器，切换回页面时自动同步最新数据。
- **可选口令隐私保护**：在 `docker-compose.yml` 中配置 `ACCESS_PASSWORD` 即可开启访问口令登录。
- **旧数据无痛迁移**：升级前曾在浏览器 `localStorage` 记录过数据的设备，首次打开会自动提示一键上传到服务器。
- **PWA 手机端支持**：支持添加到手机主屏幕、独立窗口、刘海屏安全区适配。
- **HBG-CycleEngine 混合预测算法**：融合 **SkipTrack (2025)** 贝叶斯漏记检测、**Li et al. (2022)** 广义泊松生成式模型（带欠离散校准与推迟在线条件更新）、分层贝叶斯收缩与 Huber 鲁棒卡尔曼滤波。

## Debian + Docker 部署

```bash
git clone https://github.com/laniandott/shengli.git
cd shengli
docker compose up -d --build
```

启动后访问：`http://<你的Debian服务器IP>:8088`（端口可在 `docker-compose.yml` 中修改）。

- **数据位置**：宿主机 `./data/entries.json`（备份为 `./data/entries.bak.json`），重建或升级容器都不会丢失。
- **开启口令保护（推荐公网部署时启用）**：编辑 `docker-compose.yml`，取消 `ACCESS_PASSWORD` 注释并填入密码，然后执行 `docker compose up -d`。

### 更新代码

```bash
cd shengli
git pull
docker compose up -d --build
```

## 运行算法回测（可选）

```bash
node benchmark.mjs
```
