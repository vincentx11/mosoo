# mosoo 自托管上线前检查单

> 适用范围：新部署上线前的逐项确认，以及每次版本升级部署后的复核。两种网络形态都要走：**形态 A（局域网 IP + HTTP）**与**形态 B（域名 + HTTPS）**。数据库与会话数据的灾难恢复见 [`disaster-recovery.md`](disaster-recovery.md)；会话工作区/记忆的恢复操作见 [`recovery-manual.md`](recovery-manual.md)。
> 写法约定：主机地址一律写作 `<POC_HOST>`；凭据只写键名，值保存在部署目录的 `.env`，不要外传。每条命令的原文出处是 [`docker/README.md`](../../docker/README.md) 与配置文件本体，本单不复述机制细节。

## 1. 部署基线（两种形态共用）

部署目录为 `docker/`（VM 上为 `/data/mosoo/src/docker`），镜像先构建再启动，一次 `docker compose up -d` 即完成安装（启动顺序、迁移应用与首次配置渲染都由入口脚本承担，见 README「Quickstart」「What the bootstrap does」）。

```bash
docker compose up -d              # 仅本机访问（默认回环绑定）
docker compose --profile web up -d # 需要 Web 控制台时
```

## 2. 形态 A：局域网 IP + HTTP

适用：可信内网内的小规模多租户；没有域名/证书时的默认形态。

- [ ] `API_BIND` 与 `WEB_BIND` 在 `.env` 里设为局域网地址（出厂默认 127.0.0.1，只服务本机）。改过绑定后 `docker compose up -d` 重建生效。
- [ ] `MOSOO_PUBLIC_ORIGIN=http://<POC_HOST>:8080`（走 Web 控制台时必须是 **8080 控制台地址**，不是 8787——它同时充当登录组件的可信来源，写成 API 裸端口会导致控制台页面能打开但登录失败；写成回环地址则会**隐式开启登录后门**，这是入口代码的既有机制，上线前务必核对拼写）。直连 API 的客户端不受影响。
- [ ] 内网边界确认：本形态没有传输加密，令牌与口令在局域网内明文流转，仅限可信网段；路由器/防火墙不得把该端口转发到公网。
- [ ] 完成后逐项执行第 4 节共用检查。

## 3. 形态 B：域名 + HTTPS

适用：需要跨网段访问或长期对外提供服务的部署。出厂 nginx 只有 HTTP 站点，TLS 站点由运维自行添加。

- [ ] 域名解析指向部署主机；主机防火墙放行 80/443。
- [ ] 证书就位：按 [`docker/web/ssl/README.md`](../../docker/web/ssl/README.md) 的布局放置 `fullchain.pem` 与 `privkey.pem`（私钥不入库）。
- [ ] 在 web 容器配置中添加监听 443 的 server 块，反代行为照抄 HTTP 站点（`/api/` 转 `mosoo:8787`、WebSocket 升级表、`X-Forwarded-Proto`、读超时 300s/3600s，见 `docker/web/conf.d/nginx.conf`）；80 站点改为跳转 443。
- [ ] `MOSOO_PUBLIC_ORIGIN=https://<域名>`。**origin 协议必须是 https**：它同时是登录组件的可信来源（README「Security posture」段），写成 http 或被回环地址都会造成第 2 节所述的两类问题。
- [ ] 绑定核对：nginx 容器对外只需 443（80 仅做跳转），`WEB_BIND` 设为域名解析到的地址。
- [ ] 浏览器以 `https://<域名>` 完成注册与登录，证书链无告警；`http://` 访问应 301 到 https。
- [ ] 完成后逐项执行第 4 节共用检查。

## 4. 共用检查项（每种形态都过一遍）

### 4.1 生产姿态

- [ ] `.env` 设 `MOSOO_PRODUCTION=true`。入口脚本的机制保证：该值下 `MOSOO_EGRESS=none` 与 `MOSOO_DEV_BACKDOOR=true` 会让容器**启动失败**（不是警告），看到服务反复重启先查这两键。
- [ ] `MOSOO_DEV_BACKDOOR` 未设或为 `false`。登录后门只对回环 origin 隐式生效，因此第 2/3 节的 origin 写法也是此项的一部分。
- [ ] `MOSOO_VENDOR_PROBE_RELAXED`：默认关闭。开启后 API 会按凭证指向的**任意 http/https 地址**发起访问，含回环、私有网段与云-metadata 地址——入口脚本对此**只警告不拒绝**，须人工把关：多租户或网络可达的部署**不得**与 `MOSOO_PRODUCTION=true` 同开；仅可信内网单机且模型网关确实在内网时可接受，并在本节留档。
- [ ] 沙箱出网管控：`.env` 设 `MOSOO_EGRESS=proxy` 与 `MOSOO_EGRESS_ENFORCE=true`（后者是声明位：不装规则它只会 WARN，真正的管控靠下面两条命令），主机上执行过（root）：
  ```bash
  sudo ./egress-rules.sh install ENV_FILE=.env
  sudo ./egress-rules.sh verify
  ```
  `verify` 有 FAIL 行或退出码非零即未装到位。**dockerd 重启后规则会丢失，必须重跑这两条**——把这两条写进你的每次重启后的动作清单（README「Egress enforcement」节为原文依据）。

### 4.2 凭证

- [ ] `MINIO_ACCESS_KEY`/`MINIO_SECRET_KEY` 已改离出厂默认值。出厂默认是公开的演示值；`admin config-doctor` 的 `credential-hygiene` 检查项会对未更换的默认值给出 warn 提醒。
- [ ] `.env` 中 `MOSOO_BETTER_AUTH_SECRET`、`MOSOO_RUNTIME_ACTION_TOKEN_SECRET`、`MOSOO_VAULT_ROOT_SECRET`、`MOSOO_INTERNAL_TOKEN` 各自独立生成、不复用（生成与存放位置见 README「Where secrets live」；轮换后果对照 README「Admin token rotation」的影响表——轮换 `MOSOO_VAULT_ROOT_SECRET` 会作废全部已存模型凭证）。

### 4.3 暴露面

- [ ] 监听核对（主机上执行）：
  ```bash
  docker compose ps --format '{{.Name}}\t{{.Ports}}'
  ```
  预期：8787/8080 按第 2/3 节设定绑定；`9000` 全网卡为机制要求（沙箱经 bridge 网关回连对象存储），用防火墙限制来源；`9001` MinIO 控制台默认只绑回环（`MINIO_CONSOLE_BIND` 可改；远程运维优先用 SSH 隧道而非放开该端口）；`3128` squid 发布在全网卡，同样需要防火墙收口；8790/8791/8792 不对主机网卡发布，只存在于容器内回环。
- [ ] 公网或混合信任域主机：DOCKER-USER 链默认拒绝规则**不是出厂自带**，需按 README「Firewall: DOCKER-USER example」自行部署并持久化。

### 4.4 镜像版本固定

- [ ] 记录当前各镜像的摘要（digest）：
  ```bash
  docker compose images --format '{{.Service}}\t{{.Repository}}\t{{.Tag}}\t{{.ID}}'
  ```
  把输出存入部署档案（升级回滚要靠旧镜像 ID 重新打标，README「Upgrade & rollback」）。
- [ ] MinIO 用的 `:latest` 是文档化的例外：部署后改为按摘要固定（`MINIO_IMAGE` 键覆盖），否则重启可能换版本（README「Image pinning」）。
- [ ] 若手工重打了 `mosoo-server:local`/`mosoo-web:local` 标签：必须
  ```bash
  docker compose up -d --force-recreate mosoo
  ```
  ——compose 按镜像 ID 判断是否重建，标签指向新镜像时它察觉不到（README「Upgrade & rollback」的"标签错位"陷阱）。

### 4.5 数据库

- [ ] 完整性抽查（参考做法，未实跑；对**运行中的库只读打开**，避免与平台争写事务）：
  ```bash
  docker compose exec mosoo bun -e 'const {Database}=require("bun:sqlite");const d=new Database("/var/lib/mosoo/d1/mosoo.sqlite",{readOnly:true});console.log(d.query("PRAGMA integrity_check").get());'
  ```
  预期输出 `ok`。出现任何报错文本立即按 [`disaster-recovery.md`](disaster-recovery.md) 处理，不要带病上线。
- [ ] 防损坏配置在位核对（三处 grep，均在部署目录）：
  ```bash
  grep -n "stop_grace_period" docker-compose.yaml            # 预期 30s
  grep -n "journal_mode\|synchronous" ../apps/selfhost/src/d1/sidecar-database.ts
  ```
  第二条预期 WAL 与 FULL 两行；它们随镜像构建，若你从旧版本升级而来且这两行缺失，先升级再上线。
- [ ] 迁移纪律：启动时自动应用未入库迁移（前滚式）；**禁止手改已应用的迁移文件、禁止重置生产库**（CONTRIBUTING「Database and migrations」、AGENTS.md）。`config-doctor` 的 migrations 检查项会核对迁移台账与本地文件清单。

### 4.6 收尾确认

- [ ] 全量自检跑通（预期 `all checks passed`；`credential-hygiene` 出现 warn 属可带上线项，但须在第 4.2 节留档说明何时消除）：
  ```bash
  docker compose exec mosoo bun /opt/mosoo/apps/selfhost/bin/admin.ts \
    config-doctor --config /var/lib/mosoo/deploy/selfhost.config.json
  ```
- [ ] 首个账号注册与登录走通（邮件验证码流程见 README「Admin CLI operations」附近段落；`MOSOO_EMAIL_PROVIDER=file` 时验证码落在状态目录 `email/` 下，生产部署应配 SMTP）。
- [ ] 备份姿态确认：持续备份目前**未启用**（用户裁定），上线后首次动作应是按 [`disaster-recovery.md`](disaster-recovery.md) §3 做一次手动快照，并把此后每次升级前的快照步骤纳入升级流程。

## 5. 每次升级后的复核清单

升级操作本身按 README「Upgrade & rollback」执行，升级完成后回到本单：4.1 全部（含重跑 `egress-rules.sh install` + `verify`）、4.4 记录新 digest、4.5 完整性抽查与三件套在位、4.6 全量自检。回滚仅在迁移链保持兼容时安全——迁移是前滚追加式，回滚镜像不回滚数据库。
