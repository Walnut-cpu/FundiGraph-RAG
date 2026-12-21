# 部署到 GitHub + Render（公网访问，每个用户独立账号）

这份说明介绍如何把 FundiGraph Studio 部署成 Render 上的公网网页：别人拿到 `https://xxx.onrender.com` 链接就能打开、自己注册、各自登录，
而管理员账号、API Key、后台监控都只有你自己能看到。

## 一、部署后的权限与隔离（先看这个）

| 项目 | 其他用户（公网访客） | 管理员（你） |
| --- | --- | --- |
| 注册 / 登录 | 可以，自助注册普通账号 | 使用环境变量指定的管理员账号登录 |
| 右上角“设置”（模型 Key、Neo4j 密码） | 看不到按钮，接口返回 403 | 可见、可改、可测试连接 |
| 后台 `/admin.html` | 能看到页面壳，但接口 403，拿不到任何数据 | 可看所有用户、所有问答记录、调用统计 |
| 会话与问答记录 | 只能看到自己的 | 能看到自己的 + 后台里的全部记录 |
| API Key | 不暴露；只存在 Render 环境变量或服务器磁盘配置里，接口只返回脱敏预览 | 同左，可在设置里查看脱敏预览 |

要点：

1. **管理员不再靠“第一个注册的人”**。在 Render 配置 `FUNDIGRAPH_ADMIN_USERNAME` 与 `FUNDIGRAPH_ADMIN_PASSWORD` 后，
   服务启动时会自动创建/更新这个管理员账号，之后任何自助注册的用户角色都只能是 `user`。
2. **每个用户独立**：会话（`/api/conversations`）与问答记录（`/api/qa-records`）都按 `userId` 隔离存储和查询。
3. **共享 Key 防刷**：`FUNDIGRAPH_DAILY_LIMIT`（如 `30`）限制每个用户过去 24 小时最多提问次数，超过返回 429。
   所有用户的提问都会记入问答记录，管理员在后台可审计。

## 二、上传到 GitHub

项目目录 `E:\Users\Siyani Chen\Documents\Agent` 已准备好 `.gitignore`、`package.json`（含 `neo4j-driver` 依赖）、`render.yaml`。
`.gitignore` 已排除 `data/`（真实用户、会话、问答记录）、`node_modules/`、`vendor/node_modules/`、`*.log`，不会把密钥或用户数据推上去。

```bat
cd /d "E:\Users\Siyani Chen\Documents\Agent"
git add .
git status
rem 确认列表里没有 data\、node_modules\、vendor\node_modules\，也没有任何 sk- 开头的 Key
git commit -m "FundiGraph Studio: GPT/DeepSeek + Neo4j + 用户登录与问答记录"
git branch -M main
git remote add origin https://github.com/<你的GitHub用户名>/<仓库名>.git
git push -u origin main
```

建议仓库设为 **Private**（Render 私有仓库也能部署，免费计划支持）。代码里不含任何 Key；Key 只写在 Render 环境变量里。

## 三、在 Render 上创建服务

### 方式 A：Blueprint（推荐，自动读取 render.yaml）

1. 登录 https://dashboard.render.com → **New +** → **Blueprint** → 选择你的 GitHub 仓库 → Apply。
2. Render 会按 `render.yaml` 创建 Web Service `fundigraph-studio`：
   - Runtime: Node，Build: `npm install`，Start: `node server.mjs`，健康检查: `/api/ping`
   - Disk: `fundigraph-data` 挂载到 `/var/data`（数据与配置都在这里，重新部署不丢）
3. 按提示填写标记为 `sync: false` 的环境变量（至少填管理员账号密码 + 一个模型 Key，见下表）。

### 方式 B：手动创建 Web Service

**New +** → **Web Service** → 选仓库，然后：

- Runtime: Node
- Build Command: `npm install`
- Start Command: `node server.mjs`
- Health Check Path: `/api/ping`
- Advanced → Add Disk：Name `fundigraph-data`，Mount Path `/var/data`，Size 1 GB
- 在 Environment 里添加上表变量

### 环境变量一览

| 变量 | 必填 | 说明 |
| --- | --- | --- |
| `FUNDIGRAPH_ADMIN_USERNAME` | 是 | 管理员用户名（3-32 位字母/数字/下划线/点/短横线，会自动转小写） |
| `FUNDIGRAPH_ADMIN_PASSWORD` | 是 | 管理员密码（至少 6 位；每次启动会同步为这个值） |
| `FUNDIGRAPH_DATA_DIR` | 是（用 Disk 时） | `/var/data`，用户/会话/问答记录/事件存放目录 |
| `FUNDIGRAPH_CONFIG_DIR` | 是（用 Disk 时） | `/var/data/config`，网页“设置”里保存的配置 |
| `FUNDIGRAPH_DAILY_LIMIT` | 否 | 每个用户 24 小时提问上限，如 `30`；留空或 `0` 不限制 |
| `OPENAI_API_KEY` | 二选一 | OpenAI GPT Key |
| `OPENAI_BASE_URL` | 否 | 默认 `https://api.openai.com/v1` |
| `OPENAI_MODEL` | 否 | 默认 `gpt-4o` |
| `DEEPSEEK_API_KEY` | 二选一 | DeepSeek Key |
| `DEEPSEEK_BASE_URL` | 否 | 默认 `https://api.deepseek.com` |
| `DEEPSEEK_MODEL` | 否 | 默认 `deepseek-chat` |
| `NEO4J_URI` | 否 | 云端 Neo4j 地址，如 `neo4j+s://xxxx.databases.neo4j.io` |
| `NEO4J_USERNAME` / `NEO4J_PASSWORD` / `NEO4J_DATABASE` | 否 | 云端 Neo4j 凭据与库名（通常 `neo4j`） |
| `PORT` | Render 自动注入 | 服务已自动读取，无需配置 |

模型 Key 也可以不写环境变量：部署后由管理员登录，在网页右上角“设置”里填写并保存（配置会写到 `/var/data/config`，随磁盘保留）。
环境变量的优先级高于网页设置。

> **关于免费计划（Free）**：Render 免费实例不支持持久磁盘，且 15 分钟无访问会休眠（再次打开需要等十几秒唤醒）；
> 休眠、重启或重新部署后，`/var/data` 之外的写入会丢失 → 用户账号、问答记录、网页里保存的设置都会被清空。
> 想让账号和记录长期保留：用 Starter 计划 + 上面 1GB Disk（约 $7/月），或后续把存储层换成外部数据库。

## 四、首次使用

1. 部署完成后打开 Render 给的地址 `https://<服务名>.onrender.com`。
2. 用 `FUNDIGRAPH_ADMIN_USERNAME` / `FUNDIGRAPH_ADMIN_PASSWORD` 登录（不是点“注册”）。
3. 右上角“⚙ 设置”：
   - 模型服务：确认 GPT / DeepSeek 显示“已配置”，或在这里补填 Key，点“测试连接”。
   - Neo4j：如果配置了云端 Neo4j，点“测试连接”，成功会显示节点数与关系数，再点“保存并重连”。
4. 把 `https://<服务名>.onrender.com` 发给其他人：他们打开后切到“注册”，自己设用户名和密码，登录即用；
   彼此只能看到自己的会话和问答记录，你在 `/admin.html` 能看到所有人的问答记录。

## 五、云端知识图谱（Neo4j）说明

Render 上的服务访问不到你本机 `localhost:7687` 的 Neo4j，有两种选择：

1. **不接图谱**：直接部署即可。右侧评分面板会自动回退到仓库内置的 `hpo_with_id_rows.json`（本地疾病-表型数据）；
   对话仍可正常使用 GPT/DeepSeek，只是不引用图谱（回答里会说明“未连接图谱”）。可在“设置”里不填 Neo4j。
2. **接云端 Neo4j（推荐 AuraDB Free）**：
   - 在 https://console.neo4j.io 创建一个 AuraDB Free 实例，记下连接地址（`neo4j+s://xxxx.databases.neo4j.io`）与密码；
   - 把本地图谱（20,400 个节点 / 42,289 条关系）导入 Aura：需要先导出本地图谱再批量写入 Aura
     （本地没有安装 APOC，需要走 Cypher 导出 + 驱动批量导入的迁移脚本；Aura Free 的容量上限请以官网当前说明为准）；
   - 在 Render 填入 `NEO4J_URI` / `NEO4J_USERNAME` / `NEO4J_PASSWORD` / `NEO4J_DATABASE`，重新部署后即接入。
   - 如果本地图谱迁移需要，我可以按你的 Aura 连接信息补一个 `scripts/migrate-neo4j.mjs`（导出 + 导入）。

## 六、常见问题

- **别人打开链接很慢**：Free 计划休眠导致，首次访问约 10~30 秒唤醒；Starter 不会休眠。
- **注册后看不到“设置”**：正常，设置仅管理员可见；模型 Key 由管理员统一配置。
- **提示“今日提问次数已达上限”**：`FUNDIGRAPH_DAILY_LIMIT` 生效，等 24 小时或管理员调大该变量后重启。
- **服务起不来**：看 Render 的 Logs；确认 Start Command 是 `node server.mjs`，健康检查路径是 `/api/ping`。
- **想备份云端数据**：把 Render Disk 里的 `data/` 与 `config/` 目录下载备份即可。
