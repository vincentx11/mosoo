# mosoo 自托管恢复手册：检查点与归档通道

> 适用范围：会话工作区与会话记忆的恢复。**不覆盖**数据库文件与状态目录的灾难恢复（那部分见 [`disaster-recovery.md`](disaster-recovery.md)）。
> 事实依据：全部机制描述以当前代码为准，数字与判据取自 2026-11-02 Linux 真机实跑报告 [`linux-verification.md`](linux-verification.md)；机制时序图见 [`business-flows.md`](business-flows.md) §4、§5，本文不复述机制细节，只给运维视角的判断与操作。
> 主机地址一律写作 `<POC_HOST>`；凭据只写键名（值保存在 `.env`，不要外传）。

## 1. 两条恢复路径

系统里有两份互相配合的东西：**归档**（每次任务成功完成时，整个会话工作区打包成的快照，存在 MinIO 备份桶里）和**检查点**（归档内部随任务一起落盘的会话记忆包，路径 `.state/native-checkpoints/<执行ID>/`）。

- **路径一：自动恢复（推荐，已实跑验证）。** 闲置回收把会话容器销毁后，**在同一条对话再发一条消息**即可：平台重建容器时自动把最近一次归档解包写回工作区，并按会话记忆游标把对应任务的检查点放回原位。不需要任何人工操作。
- **路径二：归档人工恢复（部分为参考做法）。** 归档是普通对象存储文件，可以人工列出、下载、解包；把某一份指定归档恢复进指定会话的新容器，**没有现成的一键命令**，§3 给出分步做法并逐步骤标注验证状态。

```mermaid
flowchart LR
    A[任务成功完成] --> B[整个会话工作区打包为归档]
    B --> C[写入 MinIO 备份桶 backups/归档ID/ 目录]
    A --> D[会话记忆游标登记指向本次任务]
    E[闲置回收之后 同一条对话再发消息] --> F[平台重建会话容器]
    F --> G[工作区目录为空时 解包最近一次归档写回]
    G --> H[按会话记忆游标放回本次任务的检查点]
    H --> I[继续运行 文件与会话记忆一并找回]
    C --> G
    D --> H
```

## 2. 自动恢复的运维确认

**怎么触发验证**：任务结束约 5 分钟后（实测销毁落在 5–10 分钟区间，因为收尾连接会刷新活动时间，见 `linux-verification.md` §4），在同一条对话发一条新消息即触发冷启动恢复。

**日志确认（看什么算"真的找回来了"）**：

```bash
docker compose logs mosoo | grep -E "runtime.driver.provision"
```

- 成功一轮冷启动会出现 `runtime.driver.provision.started` 和 `runtime.driver.provisioned` 两行；后者带 `nativeResumeRefPresent: true`，表示本次确实读了会话记忆游标并恢复检查点；同时带 `timings` 分项，其中 `restoreNativeCheckpoint` 实跑参考值约 1612 ms、"恢复工作目录"约 1333 ms（2 核 2G 机器）。
- 出现 `runtime.driver.provision.failed` 或会话消息里 run 报错 `runtime.provision_failed`：看具体错误文本再对照下表；`runtime.capacity_exhausted` 是容量满，可稍后重发，不是数据问题。

**"没有可用检查点"时的明确报错（原样界面文本）**：

- `Thread <会话ID> has no committed workspace checkpoint. Retry this Thread after the previous turn finishes checkpointing; contact support if recovery remains unavailable.` —— 该会话从未有成功完成的任务落过检查点。
- `Thread <会话ID> workspace checkpoint could not be restored. Retry this Thread; contact support if recovery remains unavailable.` —— 有记录但恢复失败，先重试，持续失败查 MinIO 与数据库连通。

系统在没有可用检查点时宁可报错，**不会**静默给一个空工作区。

**检查点归档存放在哪、叫什么**：

| 内容 | 位置 | 命名 |
|---|---|---|
| 工作区归档（含检查点） | MinIO 桶 `mosoo-sandbox-state` | `backups/<归档ID>/data.sqsh`（归档本体）+ `backups/<归档ID>/meta.json`（大小、创建时间、有效期；meta 后写，写了才算可见） |
| 归档内的会话记忆包 | 解包后位于会话工作区内 | `.state/native-checkpoints/<执行ID>/`（`manifest.json` + 文件副本） |
| 数据库侧账本 | `<MOSOO_STATE_DIR>/d1/mosoo.sqlite` 的 `sandboxBackups` 表 | 每次成功任务一行，状态 `ready` |

归档ID 是标准 UUID 形式；有效期按 10 年配置，由恢复侧检查，MinIO 不设自动清理规则。

**失败形态速查**：

| 形态 | 表现 | 含义 |
|---|---|---|
| `runtime.provision_failed` | run 直接报错，界面重试提示不可重试 | 装配某一步失败；对照上面两条报错文本与日志定位 |
| `runtime.capacity_exhausted` | run 报错但可重试 | 活跃沙箱数量到上限（全部署 50 / 单账号 5），等回收或清理 |
| 每轮任务约 4 秒即 `provision_failed`、容器内服务日志显示请求体为空 | 全部会话同形失败 | 隔离模式切到了 runsc/gVisor 的机制性冲突（本方案不支持，切回默认 hardened 即恢复），见 `linux-verification.md` §5 |
| "Runtime subject is busy with lifecycle maintenance." | 发消息持续被拒 | 有生命周期操作占着该会话主体（常见为上一次销毁没做完）。维护循环每 60 秒运行一次，但卡住的操作要静置满 10 分钟才会被接管续修，所以十来分钟内被拒多属自愈窗口；超过约 12 分钟仍持续被拒再人工介入 |

**边界（务必如实理解）**：只有**成功完成**的任务才会落下新的归档与检查点；失败、取消、超过 2 小时上限被系统停掉的任务不会。因此恢复永远回到"最近一次成功完成"的状态，而不是最近一次运行过的状态。

## 3. 归档通道的人工恢复分步操作

先说清楚现状：`admin` 工具（`docker compose exec mosoo bun /opt/mosoo/apps/selfhost/bin/admin.ts <命令> --config /var/lib/mosoo/deploy/selfhost.config.json`）有队列与沙箱管理命令（`sandbox-list`、`sandbox-reclaim <沙箱ID> --yes` 等），**但没有"把指定归档恢复到指定会话"的命令**。所以分两种做法：

### 3.1 优先用自动通道（已验证）

绝大多数场景下"恢复"的正确做法就是 §2：回原会话发消息，平台自己把最近归档找回来。这不是权宜之计——它是唯一在真机上完整演练过的路径（含一次"容器内写标记文件→销毁→冷启动读回"，文件原样找回）。

### 3.2 人工挑选归档恢复（参考做法，未实跑，逐步标注）

需要回到**某一次特定任务**的状态（而不是最近一次）时，按下面步骤手工处理。每一步凡未实跑的都标注"参考做法"：

1. **列出归档（参考做法）**：用任意 S3 客户端连 MinIO：端点 `http://<POC_HOST>:9000`，桶 `mosoo-sandbox-state`，前缀 `backups/`；凭据为 `.env` 里的 `MINIO_ACCESS_KEY` / `MINIO_SECRET_KEY` 两键的值（只在运维机内使用）。每个任务成功完成都会新增一对 `data.sqsh`/`meta.json`。也可以只读方式查 `sandboxBackups` 表把归档ID 对到具体会话与任务（库文件 `<MOSOO_STATE_DIR>/d1/mosoo.sqlite`，务必只读打开，避免与运行中的平台争写事务）。
2. **下载并核对（参考做法）**：取目标 `backups/<归档ID>/data.sqsh`，大小应与同目录 `meta.json` 的 `sizeBytes` 完全一致；不一致说明对象不完整，换一份。
3. **恢复到指定会话的新容器（参考做法）**：把归档放进该会话容器的工作区目录再解包：
   ```bash
   docker cp data.sqsh <会话容器名>:/var/backups/
   docker exec <会话容器名> /usr/bin/unsquashfs -f -d <会话工作区目录> /var/backups/data.sqsh
   ```
   会话容器名形如 `mosoo-sandbox-<沙箱ID>`，可用 `admin.ts sandbox-list` 查。两个要点：
   - **时间窗**：这一步必须发生在该会话下一次消息触发的恢复检查之前。平台规则是"工作区目录非空就跳过自动恢复"，所以人工放入之后，平台不会再覆盖你放的内容；但反过来，如果容器已被重建并自动恢复过，再手工解包就是二次改动，需自己确认想要的最终内容。
   - **会话记忆不跟人走**：人工换入哪份归档都不会改变会话记忆游标的指向（游标只认平台登记的成功任务）。也就是说文件内容可以回到任意一次任务，而对话记忆仍按平台登记的最近一次衔接——两者可能不一致，恢复后要按 §4 验证，不能只看文件在不在。
4. **发消息验证续跑**：按 §4 判据执行。

## 4. 验证判据

- **续跑成功的判据（与 W1 实跑一致）**：恢复完成后，在**同一条对话**里发一条消息，让模型复述回收前写入的标记内容（W1 用的是写入的"记忆数字"）；准确复述即为续跑成功。建议同时用文件级检查佐证：让模型或运维列一下回收前写入的标记文件内容。
- **检查点产生边界**：再次强调——仅任务成功完成才落检查点；如果最后几轮运行有重要改动但没跑完，那些改动不在任何归档里。
- **时延预期**：这一台 2 核 2G 验证机上，冷启动整体 7.7–7.8 秒、端到端发消息到完成 10–16 秒、恢复链路各环节都在 1–2 秒级；闲置回收实测 5–10 分钟。数字是实跑参考，不是承诺。
- **不覆盖的场景**：数据库文件损坏、状态目录丢失、MinIO 数据丢失属于灾难恢复范畴（另文），本手册的两条路径都依赖数据库与对象存储本身可用。
