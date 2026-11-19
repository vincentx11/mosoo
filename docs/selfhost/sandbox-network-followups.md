# 沙箱网络设计的后续挂账

> 本文件只是记事，不是设计。设计内容一律见 [sandbox-network-design.md](sandbox-network-design.md)。
> 提交号说明：本文引用的提交号出自 2026-11-19 提交精简之前的历史；那次只合并提交、未改动任何文件内容，完整旧历史保留在本地备份分支 `backup/pre-consolidation-20261119`。

- ~~摘除会话容器的控制网补挂~~ **已修复并实跑验证（2026-11-05，`0fa9f0ac`）**：补挂删掉，会话容器只挂自己的桥；实测新会话单网卡、默认路由走会话网关、直连公网被拦、受许通路与端到端线程全绿，"修掉前不得对外承诺会话级出站强制"的限制解除。实测记录见 [sandbox-network-verification.md](sandbox-network-verification.md)。
- ~~两条端口放行行升级为"目的地址+端口"双条件~~ **已实施并实跑验证（2026-11-05，`ae2ce68d`）**：`MOSOO_EGRESS_ALLOW_DESTS` 申报宿主侧地址，未申报 install 拒绝；计数对比证明外部同端口旧规则放行、新规则拦截，受许通路不受影响。同一份实测记录。
- ~~实施计划~~：已实施完毕（2026-11-05），九轮实跑全绿，结论与实跑记录已并入设计文档与 [sandbox-network-verification.md](sandbox-network-verification.md)；实施中发现的产品缺陷（会话控制网补挂）与其依赖的端口窗口残余均已于 2026-11-05 修复闭环（见上两条）。
- **日志设计（另出小文档）**：控制台+文件双写、纯文本格式、报错信息要完整、轮转与保留策略。
- **并发准入与资源配额（另出小文档）**：最大并发会话数配置项、达上限立即报错、cpu/mem/pids 配额暴露为 `.env` 配置键（schema 里已有默认值，缺的是配置通道）。
- **背景资料**：gVisor 复验结论（维持现状）见 [linux-verification.md](linux-verification.md)，与网络模型正交。
- **文档对齐**：`docs/selfhost/deployment-topology.md` 等既有文档按"以网络设计文档为准"补一行指向（随实施计划一起做）。
