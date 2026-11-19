# mosoo 自托管灾难恢复手册：数据库、状态目录与对象存储

> 适用范围：数据库文件（`mosoo.sqlite`）、状态目录（`MOSOO_STATE_DIR`）与 MinIO 数据目录的备份与恢复。会话工作区与会话记忆的恢复（检查点/归档两条通道）在 [`recovery-manual.md`](recovery-manual.md)，不在本文；上线前逐项确认在 [`launch-checklist.md`](launch-checklist.md)。
> 写法约定：主机地址一律写作 `<POC_HOST>`；凭据只写键名。标注"参考做法"的步骤未在真机实跑过；标注"事故中验证过"的路径来自 2026-10-30 真实事故的处置记录，但未脚本化。
> 另注意界限：仓库里的 [`docs/production-deploy-verification.md`](../production-deploy-verification.md) 是 Cloudflare 时代部署的验证手册，**与本部署形态无关**，不要拿它对照本栈的操作。

## 1. 哪些东西丢了要命

| 数据 | 位置 | 丢了意味着 |
|---|---|---|
| 数据库 | `<MOSOO_STATE_DIR>/d1/mosoo.sqlite`（含 WAL 伴生文件 `…-wal`/`…-shm`） | 账号、会话、消息、队列与归档台账全部丢失；会话内容找不回 |
| 状态目录其余部分 | `deploy/selfhost.config.json`（可再生）、`email/`（验证码文件）、`secrets/`（凭证加密材料） | 配置可由 `.env` 重新渲染；`secrets/` 丢失等同 `MOSOO_VAULT_ROOT_SECRET` 丢失——已存模型凭证全部作废（README「Admin token rotation」影响表） |
| MinIO 数据 | `MINIO_DATA_DIR`（默认 `./minio-data`），桶 `mosoo-file` 与 `mosoo-sandbox-state` | `mosoo-file`：附件与成果物丢失；`mosoo-sandbox-state`：全部工作区归档丢失——recovery-manual 的两条恢复路径都依赖这个桶，桶没了会话工作区一律找不回 |

三样都在主机磁盘上，都在状态目录或 `MINIO_DATA_DIR` 两个前缀下。**先备份再动手**是本文所有场景的第一条。

## 2. 防损坏配置（已在版本内，升级后须复核在位）

2026-10-30 事故（Mac PoC 主机）的成因是 virtiofs 共享盘的文件模式叠加 WAL 日志与硬停机，数据库文件因此损坏。对应防护已全部落地，运维只需每次升级/换机后核对：

- 数据库侧：`PRAGMA journal_mode = WAL` 与 `PRAGMA synchronous = FULL`（`apps/selfhost/src/d1/sidecar-database.ts:23,25`）——FULL 牺牲一点写吞吐换"断电不丢已提交事务"。
- 停机侧：容器优雅停止窗口 `stop_grace_period: 30s`（`docker/docker-compose.yaml:70`），关闭流程内执行 `wal_checkpoint(TRUNCATE)` 把 WAL 合并回主库文件（`sidecar-database.ts:126`）。**因此严禁 `docker compose down -v`（删卷）与 `docker kill`/超时硬杀**；升级停机一律走正常的 `up`/`stop`。
- 挂载形态：Linux 原生 Docker 下状态目录用 bind 挂载 ext4 直连，这是有意为之；Docker Desktop（virtiofs 场景，即当年出事故的形态）请改用叠加文件 `docker/compose.state-volume.yaml` 把状态目录挪到命名卷（README「State-dir mount shapes」有五步迁移流程，`linux-verification.md` 有该风险背景）。

```bash
# 三处复核（部署目录 docker/ 内执行）
grep -n "stop_grace_period" docker-compose.yaml
grep -n "journal_mode\|synchronous" ../apps/selfhost/src/d1/sidecar-database.ts
ls ../docker/compose.state-volume.yaml
```

## 3. 例行快照（持续备份未启用，快照是现有唯一主动手段）

用户裁定暂不启用持续备份，因此**每次升级/改迁移前**必须手动快照；新部署上线后立即做一次首份快照（检查单 4.6 的最后一条）。

```bash
# 1) 状态目录整树快照（含数据库；建议先 docker compose stop mosoo 再拷贝，
#    避免拿到半写的 WAL 状态；秒级停机窗口）
docker compose stop mosoo
cp -a "${MOSOO_STATE_DIR:-./state}" "/backup/mosoo-state-$(date +%Y%m%d-%H%M)"
# 2) 验证快照完整性（只读打开；主机装有 sqlite3 时）：
sqlite3 "/backup/mosoo-state-<时间戳>/d1/mosoo.sqlite" "PRAGMA integrity_check;"   # 预期 ok
# 3) 恢复 mosoo
docker compose up -d mosoo
```

注：`sqlite3` CLI 在部署主机上**不保证存在**（参考做法）；没有 CLI 时改用临时容器验快照——
`docker run --rm -v "/backup/mosoo-state-<时间戳>:/snap:ro" alpine sh -c 'apk add -q sqlite && sqlite3 /snap/d1/mosoo.sqlite "PRAGMA integrity_check;"'`，
或在恢复 mosoo 后按检查单 4.5 的完整性抽查命令跑一遍、把库路径换成快照副本（只读）。

MinIO 数据侧快照（参考做法，未实跑）：`mc mirror` 整仓镜像到备份目的地：

```bash
mc alias set mosoo-deploy http://<POC_HOST>:9000 "$MINIO_ACCESS_KEY" "$MINIO_SECRET_KEY"
mc mirror mosoo-deploy/mosoo-file     /backup/minio-mirror/mosoo-file
mc mirror mosoo-deploy/mosoo-sandbox-state /backup/minio-mirror/mosoo-sandbox-state
```

（键名值来自 `.env`，只在运维机内使用；`mosoo-sandbox-state` 里有会话工作区归档，是 recovery-manual 两条恢复路径的依赖项。）

## 4. 场景处置

### 场景一：数据库损坏或锁死（最常见，事故中验证过处置路径）

**症状**：API 持续 5xx；日志出现数据库相关报错；`config-doctor` 的 sidecar/migrations 项 FAIL；`PRAGMA integrity_check`（检查单 4.5 命令）报错文本。

1. **先停写再取证**：`docker compose stop mosoo`（保留 `minio` 可继续运行）。对库文件先做**只读副本**，任何恢复操作都在副本旁进行，绝不在原文件上赌：
   ```bash
   cp -a "${MOSOO_STATE_DIR:-./state}/d1" "${MOSOO_STATE_DIR:-./state}/d1-corrupt-$(date +%Y%m%d)"
   ```
2. **先试轻量归位**：多数"锁死"是 WAL 伴生文件残留。确认 mosoo 已停、`d1-corrupt-*` 备份在手后，可先只把原目录内的 `…-wal`/`…-shm` 移开再启动观察一次；好了就到此为止。
3. **`.recover` 重建（事故中验证过，未脚本化）**：主库文件本身损坏时，用 SQLite 的 `.recover` 导出可救的语句重建成新库，再按台账补齐——2026-10-30 事故即以该法恢复到 124 条消息可用，缺失的消息行是**对照应用侧事件记录人工补建**的。要点：
   - 主机或临时容器需有 `sqlite3` CLI（上面说过不保证存在，可用 `docker run --rm -v <状态目录>:/s:ro -w /s/d1 sqlite:3 sqlite3 mosoo.sqlite ".recover" > /s/d1/recovered.sql` 这类临时容器写法，属参考做法）；
   - 重建库先以新文件名放旁，`PRAGMA integrity_check` 过了再替换；替换时**保留原目录备份不动**；
   - 替换后启动 mosoo，迁移台账必须原样可读（迁移是追加式，缺行会被启动期核对逮住）。
4. **验证**：`config-doctor` 全绿；登录成功；旧会话可打开、消息在位；按 [`recovery-manual.md`](recovery-manual.md) §2 走一轮冷启动确认归档通道仍可用（它查的是 `sandboxBackups` 台账 + MinIO 桶两侧）。

**边界**：`.recover` 不保证全量找回——损坏点之后的写入可能缺失；缺行需人工对照事件记录补齐，补不齐的就缺着。这就是第 3 节快照存在的理由。

### 场景二：状态目录丢失

**症状**：配置/邮箱/凭证材料/数据库所在目录整体没了（误删、磁盘报废）。

1. 有快照：`docker compose stop`，把快照整树放回 `MOSOO_STATE_DIR` 原位，`docker compose up -d`；启动时配置会按 `.env` 重新渲染（`deploy/selfhost.config.json` 是渲染产物，可再生），迁移台账随库文件一起回来。放回后按场景一第 4 步验证。
2. 无快照：等同于一次全新部署——账号、会话、消息全部丢失；`secrets/` 丢失同时使 MinIO 里已存工作区归档失去台账对应（`sandboxBackups` 表没了，平台不再知道有哪些归档；归档对象本身还在桶里，人工按 recovery-manual §3 的挑选流程还能看到，但无法自动接回任何会话）。如实把这一后果写进部署档案。

### 场景三：MinIO 数据丢失

**症状**：桶报错/空桶；附件下载失败；会话冷启动报 `Thread … workspace checkpoint could not be restored…`（recovery-manual §2 的原文报错）。

1. 有镜像：`docker compose stop minio`，把 `mc mirror` 目的地数据放回 `MINIO_DATA_DIR`（对象存储文件按原桶/键名布局摆放即可，参考做法），`up -d` 后 `config-doctor` 的 buckets 项须过。
2. 无镜像：`mosoo-file` 内附件与成果物、`mosoo-sandbox-state` 内全部工作区归档不可恢复；数据库里的归档台账会变成"有账无货"——恢复路径全部失效，后续冷启动都会按 recovery-manual §2 报错。处置只剩两条：接受丢失继续运行，或整库+整仓回到同一时刻的快照（场景二第 1 步 + 本步组合）。

### 场景四：整机丢失

数据库、状态目录、MinIO 三份快照都在**另一台机器/另一块盘**上才有意义——这正是快照命令里写 `/backup` 而非就地副本的原因。恢复顺序：在新主机装 Docker 与部署目录 → 恢复三份快照到各自位置 → 从记录过的镜像 digest 固定版本（检查单 4.4）→ `docker compose up -d` → egress 规则重跑 `install`+`verify` → `config-doctor` 全绿 → 按场景一第 4 步验证。`.env` 本身要单独存档（密钥全在里面，丢了等于凭证全轮换一遍）。

## 5. 升级到出问题的回退

迁移是**前滚追加式**：回滚镜像**不会**回滚数据库（CONTRIBUTING「Database and migrations」；AGENTS.md 生产库禁止重写已应用迁移）。因此升级前快照（第 3 节）就是回退方案的底座：

- 迁移链兼容（新版本没动过库）：按 README「Upgrade & rollback」把 `mosoo-server` 标签指回记录过的旧镜像 ID 并 `docker compose up -d --force-recreate mosoo` 即可。
- 不兼容：回退 = 整机数据回滚——停栈，把升级前的状态目录快照与 MinIO 镜像放回原位，再按第 4 节场景四的收尾步骤验证。没有升级前快照就没有这条路。
