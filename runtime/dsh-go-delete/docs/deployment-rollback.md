# 启用、真机验收与回退

## 启用

1. 确认当前工作已保存、自动交接和子任务已结束。不要在本会话进行中停止引擎。SSH 原有启动命令 `dsh web` 可以继续使用，前提是 `command -v dsh` 输出 `/usr/local/sbin/dsh`。如果远端 PATH 不同，用 `/root/.local/bin/dsh-go-web web`。不要直接用 `/usr/local/bin/dsh web`，它绕过适配器。
2. 可先执行 `/root/.local/bin/dsh-go-web check`。在 dsh-go 中手动重启一次受管引擎，确保旧进程正常退出；仅刷新或重新连接同一个进程不会加载新版。不要并行启动多个同目录 Web。
3. 首次冷启动会生成独立的 `$DSH_HOME/dsh-go-delete-precutover-0.0.2.tar.gz` 和 SHA-256 旁文件（默认目录 `/root/.dsh`）。范围包括会话、存储、附件、集成、Web 配置、dsh-go 和 BC 交接状态；不覆盖旧版备份。文件权限为 0600，含私有数据，请勿公开。首次可能较慢，后续启动复核校验和。如果出现 `GO_DELETE_BUSY`，先核实旧进程的归属；如果校验或备份失败，请保留文件排查，不要删锁或绕过保护。

## 手机验收

1. 用所有者账号打开一个**新建的普通 DSH 主会话**，进入「插件 → 会话交接」，确认显示当前计数，插件指南显示 0.5.2。状态条在输入框上方，可与 `/handoff status` 对照。未匹配自动规则时显示「仅计数」是正常的。
2. 正常发一条消息后观察计数。要验收交接，使用可丢弃的测试会话，在空闲时点一次「交接并续接」。完成后打开已有目标，确认历史和续接正常，不重复发送。勿为了验收删除真实会话或改变全局策略。
3. 已登录所有者的能力接口 `GET /dsh-go/v1/capabilities` 应报告 `bridge: 0.5.0`，`GET /dsh-go/v1/sessions/deletion` 应报告 `supported: true, version: 1`。未登录的 401 是正常鉴权。若删除返回 409，先检查交接、待处理输入和任务；503 需要检查记录、版本和服务是否可用。

## 回退与恢复

下面的命令只更改两个下次启动入口，不会结束当前 Web。每次选择版本后，待工作安全结束再由使用者手动重启一次受管引擎。不要同时启动第二个实例。

回退到修复前的 0.0.2（保留删除和面板，重新禁用 HMR）：

```sh
python3 -I /root/.local/lib/dsh-go-delete-0.0.2/install-launchers.py
/root/.local/bin/dsh-go-web check
```

重新启用 0.0.3：

```sh
python3 -I /root/.local/lib/dsh-go-delete-0.0.3/install-launchers.py
/root/.local/bin/dsh-go-web check
```

回退不等于还原会话，不会撤销已完成的删除，也不降低 BC Handoff 版本。两版适配器都固定在 DSH 0.3.0-rc.2；升级 DSH 时应先重新核对兼容性。不要移除 `.dsh-go-lifecycle` 中的删除标记或 BC 的生命周期锁。
