# mosoo Self-Host 部署拓扑与镜像清单

> 本文是 self-host 模式的补充说明，与 `docker/README.md`（操作 runbook）、`docs/selfhost-notes.md`（限制清单）配套。
> 事实来源（本文提交时 HEAD `4313ea6d`）：`docker/docker-compose.yaml`、`docker/Dockerfile`、`docker/Dockerfile.web`、`docker/entrypoint.sh`、`apps/driver/Containerfile`、`apps/selfhost/src/{config.ts,sandbox/*}`、`apps/api/src/platform/selfhost/sandbox/bridge-client.ts`，以及 `docs/selfhost/` 下的设计与验证文档。
> PoC 实例中的 IP 一律以 `<POC_HOST>` 代替。
> 提交号说明：本文引用的提交号出自 2026-11-19 提交精简之前的历史；那次只合并提交、未改动任何文件内容，完整旧历史保留在本地备份分支 `backup/pre-consolidation-20261119`。

## 1. 总览

整个部署分三层：

1. **compose 静态服务**（`docker compose up` 管理，5 个服务）；
2. **运行时动态容器**（不在 compose 里，由 mosoo-server 容器内的 launcher 通过 socket-proxy 调 Docker API 创建/销毁）；
3. **网络层**（compose 的默认 bridge + launcher 动态创建的 mosoo 专属 bridge）。

关键设计（R-P3-SOCK）：**mosoo-server 容器本身不挂载 `/var/run/docker.sock`**。所有 Docker 控制都走 `mosoo-docker-proxy` 的 allow-list 转发（只放行 `containers / exec / images / networks / version` 五组 API，`BUILD` 不在内；该 haproxy 版本对非 GET 方法另有一道全局 `POST` 开关，五组 API 的写操作必须 `POST=1`，详见 §2）。唯一直接持有 daemon socket 的是首次开机的 `driver-bootstrap` 一次性服务（`bootstrap` profile，按需运行）。

```mermaid
flowchart TB
    B["浏览器 / API 客户端"]

    subgraph SRV["容器 mosoo-server（镜像 mosoo-server:local）"]
        WRK["workerd isolate<br/>apps/api（Hono/GraphQL/WS/DO）<br/>:8787"]
        LNG["launcher（Bun 进程，容器 1 号进程）<br/>:8790 D1 sidecar · :8791 邮件出口 · :8792 sandbox 生命周期<br/>squid 装配 · 60s tick"]
        WRK -->|"8790 D1 查询 · 8791 投递邮件 · 8792 sandbox 控制与 exec-proxy 中转（token）"| LNG
    end

    WEB["容器 mosoo-web<br/>nginx:1.27-alpine<br/>:8080→:80 · conf.d 宿主挂载"]
    MIN["容器 mosoo-minio<br/>quay.io/minio/minio<br/>:9000 / :9001"]
    PRX["容器 mosoo-docker-proxy<br/>tecnativa/docker-socket-proxy（digest pin）<br/>allow-list 五组 API"]
    BS["容器 mosoo-driver-bootstrap<br/>一次性（profile bootstrap）<br/>唯一 sock:rw"]
    DAEMON[("宿主 Docker daemon<br/>/var/run/docker.sock")]
    SQ["运行时容器 mosoo-squid<br/>ubuntu/squid（digest pin）<br/>:3128 出站 allow-list"]
    SBX["运行时容器 mosoo-sandbox-&lt;id&gt;<br/>镜像 mosoo-driver:compose<br/>daemon :3000 · agent-driver 进程"]

    B -->|":8080"| WEB
    B -->|"API/WS :8787"| WRK
    WEB -->|"proxy_pass /api/"| WRK
    WRK -->|"S3 API"| MIN
    WRK -.->|"daemon :3000 直连（仅 transport=direct；exec-proxy 走上图 :8792 中转）"| SBX
    SBX -.->|"WS 反连 /api/driver/socket"| WRK
    LNG -->|"tcp://mosoo-docker-proxy:2375"| PRX
    PRX -->|"allow-list 转发"| DAEMON
    BS -->|"sock:rw（仅首启）"| DAEMON
    DAEMON ==>|"launcher 动态创建"| SQ
    DAEMON ==>|"launcher 动态创建"| SBX
    SBX -->|"driver 进程 proxy → :3128"| SQ
```

（网络层没有画进图里，避免连线交叉：mosoo-control 为 routed bridge，server/squid/会话容器三方接入；每会话另有 `mosoo-sbx-<id>`（no-ICC）。`driver-bootstrap` 也在 mosoo-server 镜像上运行——构建上下文 `/opt/mosoo-driver-build` 已随 server 镜像携带，首启无需宿主机安装 bun/docker buildx 之外的任何东西。）

**容器内的三个回环监听口（launcher 侧）**

`8790 / 8791 / 8792` 都不是独立容器、也不是独立进程——它们是 launcher 这一个 Bun 进程（mosoo-server 容器的 1 号进程）里的三个进程内 HTTP 监听，默认全部只绑 `127.0.0.1`，宿主和其他容器不可达；对外发布的端口只有 8787（API）等 compose 声明的那些。

启动时机（entrypoint 渲染配置后 exec launcher，launcher 按固定顺序走到 workerd）：

1. 准备状态目录、拷入 API bundle、渲染 workerd 配置；
2. **先起 :8790（D1 兼容 sidecar）与 :8791（邮件出口）**；
3. 连接 Docker 控制通道——连不上守护进程就整体报错退出，并且把已起的监听全部停掉，绝不留"半启动"状态；连上了才 **起 :8792（sandbox 生命周期）**，egress=proxy 时随后装配/复用 squid；
4. 健康检查 :8790 并跑完数据库迁移；
5. 最后 spawn workerd，:8787 开始对外服务。

所以三个回环口都早于业务端口就绪：workerd 能应答时，它依赖的数据库 sidecar、邮件出口、sandbox 控制必然已经可用。容器停止时 launcher 反向关停（先杀 workerd，再关三个监听）。

| 端口 | 配置项 | 职责 | 调用方 | 鉴权 |
|---|---|---|---|---|
| `127.0.0.1:8790` | `sidecar` | D1 兼容数据库 sidecar：workerd 的业务数据读写（会话、任务、事件、队列表）经此落到磁盘 SQLite；替代 Cloudflare D1 | 同容器 workerd | `x-mosoo-sidecar-token` |
| `127.0.0.1:8791` | `emailBridge` | 邮件出口：接收 worker 侧发信请求，按配置走文件信箱（登录验证码落 `state/email`）或 SMTP 真实投递；替代 Cloudflare Email。`GET /health` 免 token，`POST /email` 需 token | 同容器 workerd | `x-mosoo-selfhost-token` |
| `127.0.0.1:8792` | `sandbox.lifecycleBridge` | sandbox 生命周期门面：创建/附着/检查/停止/删除会话容器与网络、工作区归档读写、exec-proxy 的 daemon 请求中转；与 squid 装配、启动时遗留网络清理共用同一个 Docker 控制客户端 | 同容器 workerd（见 §3 路由清单） | `x-mosoo-selfhost-token` |

三个地址都由 `docker/render-config.mjs` 渲染进 `/var/lib/mosoo/deploy/selfhost.config.json`（业务侧读取的同源配置），改端口需重渲染配置并重建容器。

**mosoo-docker-proxy 的职责边界**（注意区分上图中的两条路径）：

- **Docker 控制面——只此一道门**：创建/销毁会话容器与网络、拉镜像、经 exec 的容器内执行与 archive 传输，全部走 `launcher → mosoo-docker-proxy → 宿主 daemon`。proxy 管的是 **Docker API** 这一件事：mosoo-server 容器不持有 sock，proxy 以 `:ro` 唯一持有，且只放行五个 allow-list 组（containers/exec/images/networks/version）。即便 mosoo 应用被完全攻破，能做的也只有 allow-list 内的 API——改挂载、扩权限等能力从来不在链路上。
- **运行时数据面——分传输方式**：会话容器建好并接入 mosoo-control 后，worker 侧对 daemon `:3000` 的调用按 `sandbox.transport` 走两条不同的路。**`direct`**：跨容器直连，容器间普通网络流量，Docker API 不参与（注意：原生 Linux 实测该模式不可用——跨网桥的连接探测被转发规则丢弃；Mac/Linux 的全部真实部署证据都是 exec-proxy）。**`exec-proxy`**：同样经 `:8792` 门面，launcher 用 Docker 控制通道在容器内现起一个 curl 去访问它自己的 `127.0.0.1:3000`，不存在容器间连接——此时请求体与响应内容以 exec 流/文件拷贝的形式穿过 docker-proxy 通道，但 proxy 本身仍只做 Docker API 过滤，不是 HTTP 代理、不理解业务协议。driver 反向 WS 连回 workerd 两种方式下都一样。

## 2. compose 静态服务：镜像与来源明细

| 服务                 | 容器名                 | 默认镜像（env 覆盖变量）                                                                                      | 镜像来源 / 基础镜像                                                                                                                                                                                                                                                                                                                                                                           | 角色与关键装配                                                                                                                                                                                                                                                                                                                                                                                    |
| -------------------- | ---------------------- | ------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `mosoo`              | mosoo-server           | `mosoo-server:local`（`MOSOO_SERVER_IMAGE`）                                                                  | 本仓库构建：`docker/Dockerfile`。build 阶段 `oven/bun:1.3.9`；**final 阶段 `debian:12-slim`**，携带：bun 运行时、`node_modules`（含 **`@cloudflare/workerd-linux-64`**——launcher 从 npm 包取 workerd 二进制，非独立镜像）、API bundle `/opt/mosoo/target/selfhost/bundle.js`、selfhost launcher、**静态 docker CLI（取自 `docker:28.3.3-cli` 镜像的 COPY）**、`curl/ca-certificates/iproute2` | 应用服务器：workerd 上跑 apps/api（Hono），launcher 提供 SQLite(D1)、队列、sandbox lifecycle-bridge、squid 配置。端口 `${API_BIND:-127.0.0.1}:${API_PORT:-8787}`；状态卷 `./state:/var/lib/mosoo`（SQLite、squid.conf、配置、上传 outbox 都在这）；`MOSOO_DOCKER_ENDPOINT`/`DOCKER_HOST` 默认 `tcp://mosoo-docker-proxy:2375`。entrypoint 用 docker CLI 预拉 squid digest 镜像并 inspect 驱动镜像 |
| `web`                | mosoo-web              | `mosoo-web:local`（`MOSOO_WEB_IMAGE`）                                                                        | 本仓库构建：`docker/Dockerfile.web`。build 阶段 `oven/bun:1.3.9`（前端产物）；**final 阶段 `nginx:1.27-alpine`**                                                                                                                                                                                                                                                                              | 控制台静态站 + 反向代理。**路由不烤进镜像**：宿主 `docker/web/conf.d/` 整目录挂载为 `/etc/nginx/conf.d`（改路由 → `restart web` 即可，不重建）；`docker/web/ssl/` 挂载可放证书；profile `web` 可选启动，端口 `:8080→:80`                                                                                                                                                                          |
| `minio`              | mosoo-minio            | `quay.io/minio/minio:latest`（`MINIO_IMAGE`）                                                                 | 上游官方镜像；**默认走 quay.io**——Docker Hub 的 minio 分发已确认失效（2026-10-21 验证）。mutable tag `:latest` 是文档化后的例外（R-P3-MINIODIG），镜像源不同的部署请覆盖并 digest pin                                                                                                                                                                                                         | S3 端点，承接 R2 adapter（对象存储：附件、成果物、multipart staging）；`server /data --console-address :9001`；卷 `./minio-data:/data`；healthcheck `/minio/health/live`，mosoo 依赖其 `service_healthy`                                                                                                                                                                                          |
| `mosoo-docker-proxy` | mosoo-docker-proxy     | `tecnativa/docker-socket-proxy@sha256:1f5038b5…3459`（`MOSOO_SOCKET_PROXY_IMAGE`，digest pin，R-P3-PROXYIMG） | 上游镜像，haproxy 静态转发                                                                                                                                                                                                                                                                                                                                                                    | **daemon socket 的唯一常驻持有者**（`:ro` 挂载）。env allow-list 恰好五个组 `CONTAINERS/EXEC/IMAGES/NETWORKS/VERSION="1"`（与 `docker-client.ts` 实际发起的 API 调用一一对应），**另需 `POST="1"`**：该 haproxy build 首条规则 `http-request deny unless METH_GET                                                                                                                                 |     | env(POST)`，默认 `POST=0`使 proxy 静默变**只读**——包括这五组在内的所有写请求（create/start/stop/rm/exec/pull/network rm）都在分组规则生效之前被拒绝（PoC 实测 2026-10-27：回收时删除会话网络永远返回 403，会话卡在`destroying`，容量被耗尽；冷启 drill 因控制网在直连 sock 时代已建好、只走 GET 检查全部命中已有结果，没有暴露这个问题）；`read_only`+ tmpfs`/tmp /run`（haproxy 入口要写这两处）；镜像无 shell 故不设 healthcheck |
| `driver-bootstrap`   | mosoo-driver-bootstrap | 与 mosoo-server 同镜像（`MOSOO_SERVER_IMAGE`）                                                                | 同上（server 镜像自带驱动构建上下文）                                                                                                                                                                                                                                                                                                                                                         | **仅首次开机**：profile `bootstrap`，一次性 `docker build -f /opt/mosoo-driver-build/Containerfile -t "$MOSOO_DRIVER_IMAGE"`；这是 compose 中唯一 `sock:rw` 挂载处。注意 compose 里写的是 `$$MOSOO_DRIVER_IMAGE`——单 `$` 会被 compose 解析期插值成空串导致 `-t ""` rc=125（全新主机实测），`$$` 渲染成字面 `$` 后由容器内 sh 按本服务 env 默认 `mosoo-driver:compose` 展开                        |

## 3. 运行时动态容器（launcher 经 socket-proxy 创建，不在 compose 中）

| 容器                      | 命名                                                        | 镜像（配置项）                                                                                     | 基础镜像 / 来源                                                                                                                                                                                                                                                                  | 说明                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| ------------------------- | ----------------------------------------------------------- | -------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| egress 代理               | `mosoo-squid`                                               | `sandbox.egress.image`，默认 `ubuntu/squid@sha256:6a097f68…029`（compose env `MOSOO_SQUID_IMAGE`） | Docker 官方 ubuntu/squid（digest pin）                                                                                                                                                                                                                                           | **全部署共一个共享实例**（固定名 `mosoo-squid`，`SQUID_CONTAINER_NAME`；launcher ensure/复用，**非**每会话容器配一个）。`MOSOO_EGRESS=proxy` 时由 launcher 创建；`http_port 3128`、宿主绑定、squid.conf 以 `stateDir/sandbox/squid.conf:ro` 挂载；加入 **mosoo-control** 网络（routed，R-P2-39）。squid.conf 内容与期望不一致时对 running 容器执行 `squid -k reconfigure`（R-P3-SQUIDCONF，失败则双 WARN）。ubuntu/squid 需保留 SETUID/SETGID（CapDrop ALL 会 fatal，R-P2-45）。共享实例 = v1 全局单一出站策略，这正是 self-host v1 对会话 `limited` 网络策略显式抛错的原因。不做 compose 静态服务的原因：mosoo-control 是 launcher 运行时创建的动态网络，compose 服务只能挂接 up 时已存在的网络（external 声明在缺网时直接 fail）；且 egress 开关/镜像/allow-list 统一以 selfhost 配置为唯一配置来源（launcher ensure/复用/配置不一致时热更新），compose 保持最简                                       |
| 会话沙箱（agent runtime） | `mosoo-sandbox-<sandboxId>`（网络 `mosoo-sbx-<sandboxId>`） | `MOSOO_DRIVER_IMAGE`，默认 `mosoo-driver:compose`                                                  | 本仓库 `apps/driver/Containerfile`，由 driver-bootstrap 首启构建。**基础镜像 `docker.io/cloudflare/sandbox:0.12.9@sha256:4a56a37a…85fe`**——即设计文档所指的上游 sandbox 镜像（config-doctor 的 "sandbox image" 检查项查的就是它），并同步 `oven/bun:1.4.0`（digest pin）注入 bun | 每个会话一个容器（该会话的多次 run 共用；空闲 5 分钟后由维护销毁，见 business-flows §5）。镜像内烤入四类 agent runtime（构建期校验，`runtime-image-check.mjs`）：**claude-agent-sdk `0.3.295`（→ `/usr/local/bin/mosoo-claude-code`）、opencode `1.18.25`（`opencode-linux-x64-baseline`，ACP fallback 默认命令 `opencode acp --pure`）、OpenAI runtime `0.152.0`、pi `0.99.2`**；Python 依赖面按 `environment-package-managers.json` 白名单安装；入口 `/usr/local/bin/agent-driver`（`apps/driver/dist/driver.mjs`）；daemon 监听 `:3000`（来自基础镜像 cloudflare/sandbox），`EXPOSE 20000-59999` 承载 driver 控制端口（按 driverInstanceId FNV-1a 哈希落在段内，同一 driver 实例稳定）与会话内用户服务/预览端口。加固：`CapDrop ALL`、`no-new-privileges`、pids/CPU/内存按 `sandbox.instanceType`；`isolation=hardened` 走默认 runc，`gvisor` 切 `runtimeName=runsc`。切换开关是 env `MOSOO_SANDBOX_ISOLATION`（compose → entrypoint → 渲染进配置；不设即 `hardened`，不认识的值在渲染期直接报错退出）。`gvisor` 的前提是宿主机已安装 runsc 并注册进 `/etc/docker/daemon.json`，否则会话容器创建直接报 "Unknown runtime specified runsc"；Linux 原生复验已按 P3 程序在 2026-11-02 执行，**结论为不通过**：runsc 沙箱运行期间，Docker 的 archive 接口会静默丢失从宿主写入容器文件的数据（写入返回成功、容器里却没有这个文件），exec-proxy 的请求体投递和备份/检查点写回因此全部失效——这是本方案文件传输架构与 gVisor 的固有冲突，不是这台宿主机的问题；维持 `hardened`，当前形态不要启用 `gvisor`，结论与机理见 [linux-verification.md](linux-verification.md) §5 |

apps/api 的 worker 侧不直接摸 Docker：`platform/selfhost/sandbox/bridge-client.ts` 调 launcher 的**同容器进程内 HTTP bridge**（`127.0.0.1:8792`，请求带 `x-mosoo-selfhost-token`；`POST /sandbox` ensure=create+start+connect（image 缺失时 server 侧 pull 兜底）、`GET /sandbox/:id` inspect（sessionIp/controlIp）、`POST /sandbox/:id/stop`、`DELETE /sandbox/:id` 幂等拆除 stop→remove --force→删会话网络、`GET/PUT /sandbox/:id/archive` 工作区备份导出/写回、`POST /sandbox/:id/daemon` exec-proxy），launcher 再经 proxy 落 Docker API。同名容器 409 = 附着复用（attach-or-adopt）。worker 对会话容器 daemon `:3000` 的调用（ping/version/execute/write/process）去向取决于传输方式：`transport=direct` 时走 mosoo-control 网络直连、不经过 bridge；`transport=exec-proxy` 时同样经本 bridge 的 `POST /sandbox/:id/daemon` 中转（上一条路由清单里的 exec-proxy 项），容器内 curl 访问自身 127.0.0.1:3000。

## 4. 网络与数据面

- 网络模型以 [sandbox-network-design.md](sandbox-network-design.md) 为准（每会话 /24 桥、地址池发号、静态出站规则）；本节记录的是现状。
- **mosoo-control**（默认名，`sandbox.controlNetwork`）：routed bridge，launcher 动态建；mosoo-server、mosoo-squid、每个会话容器都接入，server↔driver 控制流按 control IP 直达。
- **mosoo-sbx-<id>**：每会话一个 routed bridge，`enable_icc:false`（横向隔离，R-P2-39 谱系），只有对应会话容器与 control 网络桥接可达。
- **出站（egress）**：容器 create body 是 `Env:[]`——**容器级不设代理 env**；squid 地址（`proxyOrigin`，默认 `http://127.0.0.1:3128`，实际部署为 squid 容器地址）在**启动 agent-driver 进程时**注入 `HTTP(S)_PROXY/ALL_PROXY/NO_PROXY/NODE_USE_ENV_PROXY`（`config.ts:176-179`）。策略在 squid.conf（allow-list）。allow-list 的内置端口只有 80/443/8080/3128——非标端口的模型网关（例如 `http://…:9201`）会被 `deny !Safe_ports`/`deny CONNECT !SSL_ports` 拒掉（2026-10-30 Linux 首跑模型调用失败的实测原因）。要放行额外端口用 `MOSOO_EGRESS_EXTRA_PORTS`（逗号分隔，渲染进上面两条 ACL；空=与历史逐字节一致），改法：`.env` 设置后重启 mosoo 容器，launcher 会重渲染 squid.conf 并对运行中的 squid 自动执行 `squid -k reconfigure`。LLM/MCP/skill 及 GitHub 下载流量**不经 squid**——执行配置把**server 侧代理路由**（`/api/driver/{llm,mcp,skill}/…`）作为 runtime 的 base URL 注入 driver，driver 只是把请求打到 mosoo-server 自己（mosoo-control 网络内的容器互访流量），真实供应商地址由 workerd 出站（凭证校验与模型选择在服务端完成，squid 对这条路径不起任何作用）；squid 只管**沙箱主动直连互联网**的流量（工具 curl、依赖下载等）。PoC 当前实跑 `MOSOO_EGRESS=none`（driver 不注入任何代理 env）。`MOSOO_EGRESS=none` 时不建 squid、不设代理。两个运维注记：① **proxy 模式的控制面旁路（已闭合）**：Linux 实跑（2026-10-30）证实了这个组合会出事——不注入 `MOSOO_RUNTIME_NO_PROXY` 时，driver 连回控制面的 WebSocket 被送进 squid，被它的 CONNECT 拒绝规则掐断（run 5 秒即报 `Connection error.`）。修复已落在 `a4f90fd2`：proxy 模式下 `workerVars` 输出 `MOSOO_RUNTIME_NO_PROXY`（controlOrigin 主机名），业务侧再与 localhost 默认旁路合并；② 从 `proxy` 切回 `none` 时 launcher 不会拆除既有的 `mosoo-squid`（restart=unless-stopped 会继续复活），需手工 `docker rm -f mosoo-squid`（PoC 主机实测留有 up 6 天的残留实例）。
- **状态持久化**：全部在宿主可见路径——`./state`（SQLite/D1、squid.conf、selfhost.config.json、上传 outbox）与 `./minio-data`（对象存储），compose 刻意用 **bind 挂载**（backup/rsync 路径可预期）；本包**不声明任何命名卷**（早期代次 `b07332d4` 用过命名卷，`763e2550` 起全面改 bind；PoC 主机上的早期遗留卷已于 2026-10-27 移除，现存命名卷为零）。
- **升级与清理**：bind 路径不受任何 `down` 影响——升级 = 重打镜像→`up -d`（tag 指向新镜像时加 `--force-recreate`）；推倒重来用 `docker compose down` 即可，宿主数据删除永远显式删 `./state`/`./minio-data` 目录。不用 `down -v` 的理由只剩习惯性的那半：`-v` 容易被当"干净重启"开关，一旦哪天配置里再出现命名卷形态，它会把重启变成删库。

## 5. 首启与升级顺序（与 README 一致的最小图）

```mermaid
flowchart LR
    A["docker build<br/>-f docker/Dockerfile<br/>-t mosoo-server:local"] --> B["（可选）docker build<br/>-f docker/Dockerfile.web<br/>-t mosoo-web:local"]
    B --> C["compose --profile bootstrap up<br/>driver-bootstrap 一次性<br/>构建 mosoo-driver:compose"]
    C --> D["compose up -d（+ --profile web）<br/>minio healthy → proxy → mosoo"]
    D --> E["launcher 自装配<br/>建 mosoo-control / 必要时建 mosoo-squid<br/>entrypoint 预拉 squid digest + inspect 驱动镜像"]
```

已知潜在竞态（R-P3-DEPSTART，README 如实记载）：mosoo 服务里 docker CLI 那段只依赖 proxy `service_started`（haproxy 起监听有窗口期）；PoC 真机冷启动因 minio `service_healthy` 串行化未观察到，故保留为已知-latent。升级 = 重打 server/web 镜像后 `up -d --force-recreate mosoo`（tag 没变时 compose 不会重建服务，即使镜像内容已经更新）；驱动镜像只在 Containerfile 变更后重跑 bootstrap 构建。

## 6. 与早期设计记录的差异

- 早期设计记录（2026-10-14）：上游 Cloudflare 形态由 `wrangler deploy --containers-rollout` 以 `apps/driver/Containerfile` + `image_vars={RUNTIME: claude|openai|opencode|pi}` 构建容器镜像；self-host 改为一次 `docker build`。当时的 Containerfile 不消费 `RUNTIME`；当前已引入 `ARG RUNTIME=all`（可选单 runtime 精简构建），默认 `all` 一次覆盖全部 4 类 runtime。
- `@cloudflare/workerd` 在 self-host 中是**npm 依赖**（`@cloudflare/workerd-linux-64` 二进制），不是容器镜像；`runsc` 是 Docker runtime 而非镜像，需宿主安装 gVisor 并配置 `runc`→`runsc` runtime 后方可启用 `isolation=gvisor`。Linux 复验（2026-11-02）结论：不通过，维持 `hardened`（见 [linux-verification.md](linux-verification.md) §5）。
- PoC 环境曾把 config-doctor 的 sandbox-image 检查项报为 FAIL——那是镜像存在性探测用 HEAD 造成的假阴性，不代表镜像缺失。Linux 复验（2026-10-30，Docker 29.7.0 直连守护进程套接字、无代理中转）证明这不是 Mac 特有怪癖，HEAD 探测在两边都返回 404；探测已改为 GET，该项恢复可信。
