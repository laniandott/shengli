# 晴周期（shengli）

基于 **HBG-CycleEngine** 的纯本地离线生理期预测 Web 应用。所有生理期记录仅保存在浏览器本地 `localStorage` 中，不上传任何服务器。

## 算法简介

- **SkipTrack（2025, Apple Women's Health Study）**：贝叶斯漏记检测，自动识别并拆分忘记打卡造成的超长间隔。
- **Li et al.（2022, Columbia / Clue）**：广义泊松生成式周期建模（带欠离散精准校准）与推迟时的在线条件概率更新。
- **分层贝叶斯收缩 + Huber 鲁棒卡尔曼滤波 + 自适应集成**：兼顾冷启动稳定性、抗偶发压力异常值、捕捉周期缓慢漂移。

## Debian + Docker 部署

```bash
git clone https://github.com/laniandott/shengli.git
cd shengli
docker compose up -d --build
```

启动后访问：`http://<你的Debian服务器IP>:8088`（可在 `docker-compose.yml` 中修改端口映射）。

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
