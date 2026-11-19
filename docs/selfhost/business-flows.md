# mosoo Self-Host 业务流程时序图

> 本文是 self-host 模式的补充说明。部署拓扑与镜像清单见 [`deployment-topology.md`](deployment-topology.md)，运维手册见 `docker/README.md`，限制清单见 `docs/selfhost-notes.md`。
> 恢复操作手册（检查点与归档通道的人工恢复步骤与验证判据）见 [`recovery-manual.md`](recovery-manual.md)。
> 依据 HEAD `4313ea6d` 的代码走查（file:line 均可复核）；PoC IP 以 `<POC_HOST>` 代替。
> 提交号说明：本文引用的提交号出自 2026-11-19 提交精简之前的历史；那次只合并提交、未改动任何文件内容，完整旧历史保留在本地备份分支 `backup/pre-consolidation-20261119`。

**进程与组件**（所有链路共用，图中直接使用这些名称）：

- **workerd**：mosoo-server 容器内的应用进程（原有代码 `apps/api`），跑 Hono/GraphQL/better-auth，负责数据库写入、密钥加密、队列消费、GitHub/skills.sh 下载与打包、MCP/LLM/skill 的服务端代理转发，以及 Session 和 DriverConnection 两个 Durable Object（服务端保存会话连接状态的常驻对象）。
- **launcher**：同一容器内的 Bun 进程，**是本次 self-host 迁移新写的**（`apps/selfhost`，入口 `launcher.ts`），不是上游原有服务。它承担原先由 Cloudflare 平台代管的职责：内嵌 SQLite 服务（D1 兼容接口）、运行队列的定时补投、sandbox 生命周期接口（`127.0.0.1:8792`，带 token 校验）、squid 出站代理的装配、监管 workerd 子进程、每 60 秒执行一次维护任务。
- **workerd 从不接触 docker socket**：所有 Docker 操作都是 launcher 调用 mosoo-docker-proxy、由它转给宿主 Docker daemon。
- 入口：浏览器 → mosoo-web（nginx，把 `/api/` 转发到 `mosoo:8787`，WebSocket 单独升级）或直连 `:8787`。增删改查走 GraphQL `/api/graphql`；其余 REST 接口在 `/api/files*`、`/api/skill/*`、`/api/driver/*`、`/api/auth/*`、`/api/mcp/oauth/callback`。

## 1. 环境创建（createEnvironment）

创建阶段**完全不碰容器**；网络策略、环境变量、初始化脚本都要等到首次运行时才生效（生效时机见 §4）。

### 1a. 创建事务（同步，全部在 workerd 内）

```mermaid
sequenceDiagram
    participant B as 浏览器
    participant W as workerd
    participant DB as D1/SQLite
    participant M as MinIO

    B->>W: GraphQL createEnvironment
    W->>W: better-auth 会话校验
    W->>DB: ensureProjectOwnership
    W->>W: 校验规范化 config（networkPolicy、packages 精确版本、setupScript）
    W->>W: envVars AES-GCM 加密（vault）
    W->>DB: INSERT vaultSecrets（D1 仅存 key/preview/secretId）
    W->>DB: 批写 environments + environmentRevisions
    opt 声明了 packages 且尚无构建产物
        W->>M: SANDBOX_STATE_BUCKET.get 检查构建产物（未命中）
        W->>DB: api_commands 准入行（outbox）
        W->>W: 队列 send → queue_delivery(queued)
    end
    W-->>B: 返回 environment（不等待构建）
```

队列在 self-host 是同进程投递：`send` 先写入 `queue_delivery` 表，`deliveryEnabled=true` 时立即尝试交给消费者；投递失败由每 60 秒的维护任务补投、重试或按超时重新入队（见 §4.3）。

### 1b. 依赖包构建（异步，队列消费者执行）

```mermaid
sequenceDiagram
    participant Q as queue_delivery
    participant W as workerd
    participant L as launcher bridge
    participant S as 构建用临时容器
    participant M as MinIO
    participant DB as D1/SQLite

    Q->>W: deliverById → processApiCommandMessage
    W->>DB: claimApiCommand（条件更新保证同一命令只被一个消费者认领；15 分钟任务租约）
    W->>L: POST /sandbox（创建构建用临时容器）
    L->>S: daemon /api/execute：mkdir 构建目录
    L->>S: daemon /api/execute：npm/pip install --prefix
    L->>S: POST /api/backup/create（打包成 squashfs）
    W->>L: GET /sandbox/:id/archive
    L->>M: 导出 tar 上传（数据 + metadata.json）
    W->>L: DELETE /sandbox/:id（stop→remove→删临时网络）
    W->>DB: completeApiCommand
```

> **已知开放项**：构建路径直接调用 `sandbox.exec`，但代码里看不到先创建/确认这个临时容器的步骤（`environment-package-artifact-build.service.ts:102-120`、`handle.ts:390`；如果容器不存在，launcher 的转发接口会返回 502）。在 Cloudflare 上这一步由 `@cloudflare/sandbox` 的 DO 自动拉起容器，self-host v1 还没有对应的实现和验证（Plan-4 候选）。PoC 上验证过的功能没有经过这条路径。
> 各项配置的生效时机（都在首次运行时）：packages → `restoreBackup` 解开构建产物；envVars → 运行时解密注入；setupScript → 首跑执行 `runSetupScript`；networkPolicy/allowedHosts → 沙箱激活时检查（**v1 只支持 `full`；`limited` 环境仍然可以创建和保存，但它的 run 会在激活时直接报错 `self-host v1 supports networkPolicy=full only`**，`handle.ts:595`；出站走全局共享的 squid，只有一套策略）。镜像是按需拉取的：`containers/create` 返回 404 → `images/pull` → 再试一次创建。

## 2. 智能体创建（MCP / skill 导入安装 + 环境绑定）

全部在 workerd 进程内完成（写 D1、传 MinIO），**不创建容器、不进队列**；要到首次运行（§4）才有容器参与。

### 2a. 智能体骨架与 MCP 注册

```mermaid
sequenceDiagram
    participant B as 浏览器
    participant W as workerd
    participant DB as D1/SQLite

    B->>W: GraphQL createAgent
    W->>DB: 归属/默认环境校验（agent→环境 = environmentId 一列）
    W->>DB: 批写 agents + agentSkills
    B->>W: GraphQL createProjectMcpServer
    W->>W: parseHttpsUrl（MCP 只登记远程 HTTPS 地址，不装进容器；OAuth 回调是另一条独立路径）
    W->>DB: INSERT mcpServers（自带 secret 走 vault 加密）
    B->>W: GraphQL updateAgentConfig（绑定 skills+MCP+环境）
    W->>DB: 批写 agents + agentDeploymentVersions + 全量替换 agentSkills/agentMcpBindings
```

### 2b. Skill 导入/安装（REST）

解析、打包全在 workerd 内完成，产物存入 MinIO+D1，**"安装"从不进容器**。

```mermaid
sequenceDiagram
    participant B as 浏览器
    participant W as workerd
    participant X as GitHub/skills.sh
    participant M as MinIO
    participant DB as D1/SQLite

    B->>W: POST /api/skill/inspect
    W->>X: fetch tarball（服务器自己出站，不经过 squid）
    W->>W: 解析包结构（zip 也支持内存解析）
    B->>W: POST /api/skill/package（或 skills-sh/install）
    W->>W: isolate 内重建 zip + sha256
    W->>DB: 去重查询（相同内容复用已有 blob）
    W->>M: FILE_BUCKET.put skill-blob/{sha}.skill
    W->>DB: 批写 skillSnapshots + entries + skills
    opt 智能体包导入
        B->>W: GraphQL importAgentPackage
        W->>M: 读已上传 zip → 解析 → 用完即删
        W->>DB: createDraftAgentBatch（packageMcpServers/packageSkills 声明写入 configJson）
    end
```

## 3. 在智能体中发送消息测试（附件 + 文本）

### 3.1 附件上传（三步：登记 → 传输 → 完成校验）

先写到**暂存位置**（对象键 `staging/session/<sid>/<fileId>`），服务端核验通过后**复制**到正式位置（`session/<sid>/attachment/…`），再删除暂存——浏览器永远不能直接写正式位置。

```mermaid
sequenceDiagram
    participant B as 浏览器
    participant N as mosoo-web
    participant W as workerd
    participant DB as D1/SQLite
    participant M as MinIO

    B->>N: POST /api/files（purpose=session_attachment）
    N->>W: proxy_pass mosoo:8787
    W->>M: CreateMultipartUpload（大文件）
    W->>DB: INSERT file_records + file_uploads（admitted）
    B->>N: PUT /api/files/{id}/content（或 parts/{n}）
    W->>M: PutObject / UploadPart → 暂存位置
    W->>DB: 状态 → uploading
    B->>N: POST /api/files/{id}/complete
    W->>M: CompleteMultipartUpload（单 PUT 走 HeadObject 恢复）
    W->>M: Head+GetObject 核验 size/content-type
    W->>M: CopyObject 暂存 → 正式
    W->>DB: file_records ready + uploads completed
    W->>M: DeleteObject 暂存
```

### 3.2 文本消息 → 运行入队

消息、run 记录、会话事件、api-command 在**同一次 D1 批量 INSERT 中原子写入**；随后队列立即就地投递。

```mermaid
sequenceDiagram
    participant B as 浏览器
    participant W as workerd
    participant DB as D1/SQLite

    B->>W: WS /api/ag-ui/session/{id}/ws（浏览器先建立 WS，连到该会话的 Session DO）
    B->>W: GraphQL sendAgentSessionEvents(user_message, attachmentIds)
    W->>DB: ensureSessionAttachments（必须 scope=session 且 status=ready）
    W->>DB: 批插 session_messages + session_runs(queued) + session_events + api_commands
    W->>W: publishPersistedSessionRuntimeEvents → Session DO
    W-->>B: WS 帧（排队状态即时可见）
    W->>DB: queue_delivery INSERT → waitUntil deliverById
    W->>DB: claimApiCommand（条件更新，抢到才继续）
    W->>W: dispatchQueuedSessionRun（进入 §4）
    Note over W: 去重：入队时会同时尝试就地立即派发一次，两边谁先完成 queued→booting 的状态迁移谁生效，慢的一方自动作废；deliveryEnabled=false 时改由每 60 秒的维护任务投递
```

## 4. 运行智能体（runtime 创建初始化 → 成果物收集 → 终结）

> **和常见预期不同的三点**（代码实测）：
> ① driver 不是独立容器，也不是 HTTP 服务：会话容器自带一个 daemon（envd 风格，**监听 3000 端口**：`/api/ping|version|execute|read|write|mkdir|process/*|session/*|backup/create`），`agent-driver` 只是 daemon 拉起的一个**进程**。它通过**主动向外拨的 WebSocket**（`GET /api/driver/socket`）连回 workerd 的 DriverConnection DO 接收指令、回传事件（消息格式：hello/ready/heartbeat/nextCommand/pushEvents/completeRun/failRun）。
> ② 附件不做 FUSE 挂载：self-host 的 `mountBucket` 是把文件**真实下载写入容器**（ListObjects → GetObject → `/api/write` → 设成只读 `chmod a-w` + 写入标记文件，失败则删除回滚）；server 镜像已内置 `SANDBOX_FILE_BUCKET_LOCAL=true`。
> ③ 容器创建时**不带**任何代理环境变量（create body `Env:[]`）；`HTTP(S)_PROXY/ALL_PROXY/NO_PROXY/NODE_USE_ENV_PROXY` 只在**启动 agent-driver 进程那一刻**注入，指向 mosoo-squid。其中到控制面（controlOrigin）的连接必须走 NO_PROXY 旁路：self-host 的 `workerVars` 在 proxy 模式输出 `MOSOO_RUNTIME_NO_PROXY`（控制面主机名），业务侧再与 localhost 默认旁路合并；否则 driver 连回平台的 WebSocket 会被 squid 的 CONNECT 拒绝规则掐断（Linux 实跑 2026-10-30 实测：driver 5 秒即退，报 `Connection error.`）。squid 放行的端口 allow-list 内置只有 80/443/8080/3128，非标端口的模型网关（如 9201）会被 403 拒掉，需经 `MOSOO_EGRESS_EXTRA_PORTS`（逗号分隔）追加放行，见 deployment-topology.md §4。

### 4.1a 会话容器编排（冷启动）

```mermaid
sequenceDiagram
    participant W as workerd
    participant L as launcher bridge
    participant P as socket-proxy
    participant D as docker daemon
    participant S as 会话容器
    participant DB as D1/SQLite

    W->>W: hydrateRunContext（解密环境变量、定位构建产物与脚本）
    W->>DB: admitActivation（检查当前状态与容量额度）
    W->>W: configureNetworkConstraints（v1 只支持 full）
    W->>L: POST /sandbox（带 token；并发请求合并，预启动与真实启动只走一次）
    L->>P: networks/create mosoo-sbx-{id}（routed bridge，禁容器互访）
    P->>D: 转发（NETWORKS=1）
    L->>P: containers/create（image=MOSOO_DRIVER_IMAGE, Env:[], 加固限额, runsc 可选）
    Note over L,D: 404 缺镜像 → images/pull → 再试一次；409 同名容器 → 直接接管复用
    L->>P: containers/start → networks/connect mosoo-control（start 之后）
    L-->>W: {containerId, sessionIp, controlIp}
    W->>S: GET :3000 /api/ping（250ms 一次，最长 30s）+ /api/version 校验必须为 0.12.9
```

### 4.1b 工作区与 driver 装配

```mermaid
sequenceDiagram
    participant W as workerd
    participant S as 会话容器
    participant M as MinIO
    participant DB as D1/SQLite

    W->>S: /api/session/create|get（409 则接管已有）
    opt 续用工作区
        W->>M: backup 桶取上次打包的 squashfs
        W->>S: archive PUT → 容器内 unsquashfs 还原
    end
    opt 历史成果物写回
        W->>M: FILE_BUCKET GetObject
        W->>S: /api/write 写入容器
    end
    opt 本次运行的附件（真实写文件，非挂载）
        W->>M: ListObjectsV2 prefix=session/{id}/attachment/ + 配额守卫
        W->>S: 逐个 /api/write → chmod a-w + 标记文件（失败 rm -rf 回滚）
    end
    W->>DB: INSERT driver_instances
    W->>S: /api/execute：mkdir → 解开依赖包构建产物 + node_modules 软链
    W->>S: /api/execute：setupScript（按脚本内容哈希记录，执行过就跳过 + 解密 envVars + sh -e）
    W->>W: buildExecutionSpec：MCP→带授权的代理 URL、skill→签名下载 URL、LLM 代理 env、additionalDirectories 按能力裁剪（R-P3-ADDDIRS）
    W->>S: /api/write 启动配置（controlUrl、driverControlPort=由 driverInstanceId 哈希落在 20000-59999、bootToken）
    W->>S: /api/process/start agent-driver（注入 squid 代理 env）
    W->>DB: recordRuntimeProcessStarted
```

### 4.2a 回合执行与事件回流

```mermaid
sequenceDiagram
    participant S as agent-driver（容器内进程）
    participant W as workerd
    participant X as LLM 供应商 / 远程 MCP
    participant Q as mosoo-squid
    participant B as 浏览器
    participant DB as D1/SQLite

    S->>W: WS GET /api/driver/socket（driver 主动连回，凭 bootToken）
    W->>DB: 命令入队 runtime_commands
    S->>W: nextCommand 拉取指令
    S->>Q: 沙箱自己发起的互联网访问（driver 进程的 proxy env → :3128，按 squid allow-list 放行）
    S->>W: LLM 流量 /api/driver/llm/proxy/{credentialId}/*（服务端校验授权、固定模型）
    W->>X: 转发（由服务器自己出站，不经过 squid）
    S->>W: MCP 流量 /api/driver/mcp/proxy/{serverId} → 转发远程 MCP
    S->>W: pushEvents（agent_message/tool/usage/file.change…）
    W->>W: 握手检查 + 批量上限 + 去重回执 → 事件投影
    W->>DB: session_events + assistant 消息投影 + 用量结算 + run 状态
    W-->>B: Session DO → WS 帧
```

### 4.2b 成果物收集与终结

```mermaid
sequenceDiagram
    participant W as workerd
    participant S as 会话容器
    participant L as launcher bridge
    participant M as MinIO
    participant DB as D1/SQLite
    participant B as 浏览器

    Note over W,S: 成果物收集有两个来源：file.change 事件即时读取 + 结束时全量扫描 outputs/ 目录
    W->>S: /api/read（file.change）；exec find outputs/（≤100 项）
    W->>M: FILE_BUCKET.put 成果物正式对象键
    W->>DB: file_records(purpose=session_artifact)
    W-->>B: publishSessionResourceUpsert（控制台展示）
    Note over W,S: run.completed 到达之前，强制做一次完成检查点备份
    W->>S: POST /api/backup/create（容器内打包 squashfs）
    W->>L: GET /sandbox/:id/archive（经 docker-proxy 取归档）
    W->>M: backup 桶 put
    W->>DB: sandboxBackups + nativeResumeRefs（没有检查点的 completed run 会被降级处理）
    S->>W: completeRun/failRun → 终态协调：释放租约、汇总用量、服务器断开 driver socket（关闭码 1000/1011，driver 进程随之退出）、终态推给浏览器
    Note over S: 容器不随 run 结束销毁，保留下来给同一会话的下一次运行复用（复用规则见 §5）
    W->>L: 到期销毁由维护循环统一执行：DELETE /sandbox/:id → stop→remove --force→删网络
```

### 4.3 定时兜底（替代 Cloudflare cron 的机制）

launcher 每 60 秒调用一次 `POST /__selfhost/tick`（worker 内拦截处理）：重驱投递失败的命令（`redriveFailedApiCommandEnqueues`）+ 把租约超时的 `queue_delivery` 行重新入队（`sweepStaleInflight`）+ 补投到期消息（`deliverDue`）+ 沙箱维护（`runSandboxMaintenance`，每批 20 个：销毁到期的 subject、停超时 run、清理孤儿 driver_instance、修正状态滞后的 run、清过期预览、修复过期租约）。

## 5. 会话运行时的复用与重建规则

（依据代码走查，file:line 可复核；回答四个常见问题：复用的边界、通信怎么对上、异常后怎么恢复、并发怎么不互踩。）

**复用的单位是"会话"，不是智能体。** 每个会话（session）独占一条 runtime subject 记录，一条记录对应一个容器：容器名 `mosoo-sandbox-<sandboxId>`、专属网络 `mosoo-sbx-<sandboxId>`，都由这个 id 派生（`runtime-subject-record-store.ts:258-266`——`subjectId` 就是 sessionId；`lifecycle-bridge.ts:229`、`create-spec.ts:3-8`）。因此：

- **同一会话的第二次及以后的 run**：默认整层复用——容器原样保留（`handle.ts:542-580`：inspect 发现 exists+running 就直接用，只做 ping/version 校验）；容器内的 daemon 会话也复用（`sandbox-conversation-session.service.ts:60-67`）；driver 进程如果还是 ready 状态且 WebSocket 还连着，继续用同一个（`driver-session.service.ts:43-55`）。只有 driver 进程失败或已停止时，才"容器不动、只重开 driver 进程"（换一个新的 driverInstanceId，重新走 §4.1b 的装配）。要注意：**每次 run 终态协调时服务器会主动断开 driver socket**（关闭码 1000/1011，`rpc-run-terminal-controller.ts:52,104`），driver 进程随之退出，所以正常连发几轮的场景里复用的是容器和工作区这一层，driver 进程基本每轮新起；"ready 且还连着"的判定只在 prewarm 交接、上一轮 socket 尚未回收这类场景中生效。
- **不同会话即使跑的是同一个智能体，也不共享容器**；没有跨会话的空闲容器池。这不仅是策略而是硬约束：容器名和网络名由 sessionId 派生，每次挂接都有"该容器只属于该会话"的独占校验（`runtime-subject-record-store.ts:50-62` 及 `runtime-subject-store-queries.ts:125-140` 的排他绑定条件），因此不存在"容器里残留上一个会话的文件影响新会话"的情况——同名容器的接管必然发生在同一会话内。反过来，**同一会话**后续 run 看到之前 run 留下的文件（依赖、生成物、agent 自己的会话记录）正是工作区连续性的设计目标；要全新干净的环境，办法是新建会话（得到全新容器）。存在的提前量只有一种：prewarm——对某个会话提前把容器和 driver 拉热，真正有人来用时可以直接接管（prewarm 持有的占位可以被交互式运行抢占，`runtime-subject-lifecycle.service.ts:87-111`）。

**复用时通信怎么对上：服务器不记旧地址，每次现查。** 每次激活都通过 launcher 的 `GET /sandbox/:id` 实时取回 `sessionIp`（`lifecycle-bridge.ts:368-387`）：容器没重建，IP 就不变；重建了就是新 IP，下一轮读到的是新值，没有跨轮缓存的假设。driver 连回服务器用的是启动配置里的 `controlUrl`，身份 = driverInstanceId + 一次性 boot token + 代数（generation），服务器按 token 匹配才接受，过期的旧连接直接 409 拒绝（`driver-instance/do.ts:221-260`）。注意 driver 控制端口是由 **driverInstanceId** 哈希得到的（`sandbox-layout.ts:4-16`）：同一个 driver 实例复用时端口稳定，实例换铸则端口随之变化。

**异常中断后的恢复路径：**

- 容器被杀或激活中途失败：subject 先进 `destroying`，确认销毁干净后回 `cold`（`runtime-subject-lifecycle.service.ts:284-336`）；销毁本身失败会停在 `destroying`，由每 60 秒的维护任务带着原来的操作号继续修（`runtime-subject-recycle.service.ts:109-129`）——修复期间用户会看到 "Runtime subject is busy with lifecycle maintenance."。
- 下一次运行遇到 `cold`：launcher 检查发现容器不存在，就在同名网络下新建容器；发现残留的 stopped 容器则先接管、启不来就强删重建（`lifecycle-bridge.ts:275-287,340-366`）。竞态窗口内第一个重试可能显式失败一次，再试即恢复（证据档 2026-10-16 leg A）。
- 工作区内容不靠容器存活：每次 run 完成时强制打检查点（squashfs 备份进 MinIO，`session-run-completion-checkpoint.ts:121-126`）；容器重建后目录为空时自动取最近一次备份解包写回（`sandbox-conversation-session.service.ts:80-113`、`handle.ts:895-942`）。没有可用检查点时宁可报错，不静默给空工作区。
- 空闲回收：subject 激活后 5 分钟没有租约/活跃会话就被维护销毁（stop→强删容器→删网络→回 cold，`session-runtime-policy.ts:1-11`、`runtime-subject-maintenance.service.ts:158-203`）；数据库里 subject 行保留，下次运行在同一 id 上重建。单次 run 上限 2 小时，超时被维护取消。
- **v1 已知限制**：driver 与服务器之间的 WebSocket 建立后断开，driver 进程直接退出，不会自动重连续跑（`driver-control-dial.ts:9-11` 的重试只在启动阶段；`driver-process.ts:84-96`）；launcher 重启后正在执行的回合不恢复，约 2 分钟后被维护判 `run.failed`（D-T6-RESUME，见 `docker/README.md` Known limits），用户重试即可。断线重连+回合恢复在后续计划里。

**并发不互踩：** 同一会话连续发消息时 run 排队，派发用条件更新串行化（queued→booting 谁先谁生效，§3.2）；一个 driver 实例同一时刻只绑一个活跃 run（租约条件里排除"该 driver 已有其他活跃 run"，`runtime-run-lease-store.ts:22-49`）；两个操作同时想激活同一个 subject 由 10 分钟 claim 互斥，等待方最多轮询 8 秒后要么接管、要么明确报错（`runtime-subject-lifecycle.service.ts:40-42,173-183`）。容量是全部署 50 个活跃 subject、单账号 5 个（`record-store.ts:73-74`），`cold` 状态不占额度——这也是 §4.2b 容器不随 run 立即销毁、却必须被空闲回收兜底的原因。

### 5.1 时序：一次运行任务的 driver 创建/复用判定

```mermaid
sequenceDiagram
    participant W as workerd
    participant DB as D1/SQLite
    participant L as launcher bridge
    participant D as docker daemon
    participant S as 会话容器（daemon）

    Note over W,DB: run 被受理时先做"subject 激活"：两个请求同时激活同一个 subject 时，先到的持有 10 分钟 claim，另一个按 250ms 轮询、最多 8s；看到 backing_up 或 destroying 直接报"维护中"
    W->>DB: 读 subject 状态与归属绑定（按 sessionId 排他校验）
    W->>L: GET /sandbox/:id（地址每次现查，服务器不使用旧缓存）
    L->>D: containers inspect（经 socket-proxy）
    alt 容器存在且在运行（同一会话第二次及以后 run 的常见路径）
        D-->>W: sessionIp（容器没重建就还是同一个 IP）
        W->>S: /api/ping + /api/version（只校验，不重建任何东西）
        W->>S: /api/session/get（daemon 会话存在即复用）
        Note over W,S: 装配步骤照常走，但每步都有跳过条件：附件有标记文件即跳过、setupScript 内容哈希未变即跳过、依赖包已解压即跳过
        W->>DB: 该会话是否有状态 ready 且 WebSocket 还连着的 driver？
        alt 有（prewarm 交接、或上一轮 socket 尚未被回收）
            W->>DB: 直接向该 driver 入队本轮命令（一个 driver 同时只绑一个活跃 run）
        else 没有（常态：上一轮终态时 socket 已被服务器断开，driver 进程退出）
            W->>DB: 新铸 driverInstanceId
            W->>S: 按 §4.1b 走：写启动配置 → process/start agent-driver（容器不动，此刻注入 squid 代理环境变量）
            S->>W: agent-driver 主动拨回 WebSocket（新 boot token，控制端口随新 id 变化）
        end
    else 容器不存在或有 stopped 残留（空闲回收过、宿主机重启、上次激活失败）
        W->>L: POST /sandbox → 走 §4.1a 冷启动（stopped 残留先尝试接管，启不来就强删重建）
        W->>S: 工作区目录为空时解包最近一次检查点（squashfs），再把成果物记录里各路径的最新登记版本写回
        Note over W,S: 要求恢复但没有可用检查点时明确报错，不给空工作区
        W->>S: 按 §4.1b 装配并新起 driver（同右分支）
    end
```

### 5.2 时序：会话容器与 driver 的完整生命周期

```mermaid
sequenceDiagram
    participant U as 用户消息
    participant W as workerd
    participant DB as D1/SQLite
    participant L as launcher bridge
    participant S as 会话容器
    participant M as 维护循环（每 60 秒）

    U->>W: 会话首条消息：subject 记录建好时状态是 cold（还没有容器）
    W->>DB: claim 后状态转 restoring（开始占用容量名额）
    W->>L: 建专属网络+容器（§4.1a），装配 driver（§4.1b）
    W->>DB: 激活成功转 active：空闲期限 = 现在+5 分钟
    loop 每一次 run
        W->>DB: run 拿到租约：空闲期限清空（运行期间不回收）
        W->>S: 回合执行（§4.2a）
        W->>S: 提交 completed 之前强制打检查点 squashfs 进 MinIO（§4.2b；run 失败或被取消不会新提交检查点）
        W->>DB: 释放租约：空闲期限重新设为现在+5 分钟；服务器断开 driver socket，driver 进程退出
    end
    Note over S: run 结束不销毁容器：容器、daemon、工作区文件留着给同一会话下一轮（§5.1）
    alt 5 分钟内来了下一轮
        U->>W: 走 §5.1 的复用路径，容器层原样用
    else 过了期限仍没有新 run
        M->>DB: 扫到期限到期、且没有活跃 driver/租约的行
        M->>DB: backing_up：先停掉残留 driver
        M->>L: destroying：stop → remove --force → 删除会话专属网络
        M->>DB: 回 cold：subject 行保留、容量名额释放
        U->>W: 之后再来消息：同一 subject id 重建（走 §5.1 冷启动分支），内容从检查点+成果物写回恢复
    end
    Note over M,DB: 异常路径：激活中途任何一步失败 → 进 destroying，确认销毁干净后回 cold；销毁本身也失败 → 停在 destroying 并带着操作号，由维护循环每 60 秒续修（这期间用户会看到 "Runtime subject is busy with lifecycle maintenance."）；服务器崩溃留下的 restoring 残行同样被维护扫出续修；单次 run 超过 2 小时上限由维护取消
```
