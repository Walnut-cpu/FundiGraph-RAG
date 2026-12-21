# FundiGraph RAG Studio

视网膜表型推理工作台：把病例文本中的体征与知识图谱匹配，给出候选疾病排序，并用大模型生成带依据的回答。

## 功能

- **大模型问答**：支持 OpenAI GPT / DeepSeek（兼容 OpenAI 接口），回答按「结论 / 依据 / 不确定性 / 参考来源」结构化呈现，关键信息高亮。
- **知识图谱检索**：接入 Neo4j，检索实体与关系并注入大模型上下文；未连接时自动回退到仓库内置的 `hpo_with_id_rows.json` 本地数据。
- **可交互图谱**：点击/拖动/缩放节点，双击展开下级节点，聚焦模式只看当前节点及直接关联；可自定义显示节点数（默认 10）。
- **候选疾病评分与选取**：根据选中的体征实时计算候选疾病排序。
- **用户登录与问答记录**：scrypt 密码哈希 + Cookie 会话；每个用户的会话与问答记录按 `userId` 隔离，管理员可在后台查看全部记录。

## 目录结构

```
server.mjs            服务入口（Node.js，监听 0.0.0.0:4173）
server/               后端：路由 / 配置 / 大模型 / Neo4j / 存储
index.html            工作台页面
styles.css            样式
app.js                前端主逻辑（会话、图谱、评分、回答）
api.js                前端 API 封装
admin.html / admin.js 管理后台
hpo_with_id_rows.json 本地降级图谱数据（疾病-表型关系）
package.json          依赖（neo4j-driver）
render.yaml           Render 部署配置
```

## 本地运行

需要 Node.js 20+。

```bash
npm install
node server.mjs
```

浏览器打开 `http://localhost:4173`。首次使用可通过网页注册普通用户；管理员账号由环境变量 `FUNDIGRAPH_ADMIN_USERNAME` / `FUNDIGRAPH_ADMIN_PASSWORD` 指定，服务启动时自动创建。

## 部署到 Render

1. Fork 或克隆本仓库。
2. Render → **New +** → **Blueprint** → 选择本仓库 → Apply（读取 `render.yaml`）。
3. 在 Environment 里填写：
   - `FUNDIGRAPH_ADMIN_USERNAME`、`FUNDIGRAPH_ADMIN_PASSWORD`（管理员账号）
   - `DEEPSEEK_API_KEY` 或 `OPENAI_API_KEY`（至少一个模型 Key）
   - 可选：`NEO4J_URI` / `NEO4J_USERNAME` / `NEO4J_PASSWORD`（云端 Neo4j，如 AuraDB）
4. 部署完成后打开 `https://<服务名>.onrender.com`，用管理员账号登录，其他用户可自助注册。

> 注意：`render.yaml` 使用 Starter 计划（支持持久磁盘）。免费计划无磁盘且会休眠，用户账号与问答记录可能丢失。

## 数据存储

用户、会话、问答记录、事件默认写入项目下的 `data/` 目录（已加入 `.gitignore`，不会进入仓库）。可用 `FUNDIGRAPH_DATA_DIR` 指定其它目录；配置可用 `FUNDIGRAPH_CONFIG_DIR` 指定（默认是 `data/config`）。

## 安全说明

- 代码中不含任何 API Key；密钥只通过环境变量或管理员在网页设置中填写，接口只返回脱敏预览。
- 普通用户看不到「设置」入口，管理后台接口对非管理员返回 403。
