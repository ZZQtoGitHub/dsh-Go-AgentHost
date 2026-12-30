# dsh-go 远程启动与会话删除适配器 0.0.3

用于 Linux、Node 24.23.0、DSH 0.3.0-rc.2、BC Handoff 0.5.2。保留原来的 `dsh web` 入口。只有**下一次由受管启动器新建的 Web 进程**才会加载变更；只刷新页面、断开再连接已有实例，都不会切换版本。

## 从源码恢复

这是独立的 DSH Web 启动器，不属于 Agent Host 的 npm 包。这里的 `vendor/dsh-go-bridge` 是清单锁定的上游快照，与同仓其他版本分开维护。源码不含运行依赖、全局链接、配置或会话备份。仅适用于与下述布局和版本一致的环境，不是通用 DSH 安装脚本。

从仓库根目录执行（已验证 Node 24.23.0、npm 11.21.0、Python 3、Linux）：

```sh
set -eu
cd runtime/dsh-go-delete
test "$(readlink -f /usr/local/bin/dsh)" = /usr/local/lib/node_modules/@deepseek-ai/dsh/lib/bin.js
npm ci --prefix vendor/dsh-go-bridge --omit=optional --ignore-scripts --no-audit --no-fund
if [ ! -L vendor/node_modules ]; then
  ln -sT /usr/local/lib/node_modules/@deepseek-ai/dsh/node_modules vendor/node_modules
fi
./dsh-go-web check
```

先用仓库中的 `plan.json` 校验，不要通过重建清单来接受未知差异。`check` 失败就停止。若需部署，先查看[启用、验收与回退](docs/deployment-rollback.md)，确认系统级 `/usr/local/sbin/dsh` 应由此账号管理。此目录须由可信管理员独占写权限，不能让其他用户通过 PATH 执行可被低权限账号改写的启动器。

```sh
# 仍在 runtime/dsh-go-delete 中，使用与受管 Web 相同的管理员账号
set -eu
dest="$HOME/.local/lib/dsh-go-delete-0.0.3"
mkdir -p "$HOME/.local/lib"
mkdir -m 700 "$dest"  # 若已存在则停止，不覆盖
cp -a ./. "$dest/"
python3 -I "$dest/install-launchers.py"
```

安装器先校验再切换两个启动链接，不会重启 Web。请在空闲时手动重启一次受管引擎。回退命令要求旧版已保留在本机。

## 变更与边界

- `web.yml` 只挂载一套 dsh-go-bridge 0.5.0，不再向手机注册第二套删除路由。不安装额外的伙伴预设，不改用户的模型、鉴权、插件配置或全局 CLI。HMR 继承 DSH Web 默认设置，不扩大源码监听范围。沿用 0.0.2 的备份名称，避免重复备份。
- `guard.mjs` 把 BC 保护放在 JSONL 删除操作上。先拦截运行中的会话和待处理输入，再为整棵树取与 BC 相同的生命周期锁。释放代理前和写入删除标记前都重新扫描交接记录。任意成员关联未完成的导入、等待续接、已知恢复目标或锁冲突时，拒绝删除。检查记录不可读时也不放行。不会移除交接档案、收据或用户锁。
- 保留 0.0.1 的十个内存转换、任务和写入互斥、持久删除标记、失败后可重试清理。引擎源码或运行依赖不匹配会中止启动。已删除的记录不会因为回退启动器而复原。
- 安装目录独立于工作区；不依赖临时源码目录。`vendor/node_modules` 指向本机 DSH 的依赖，`pdfjs-dist` 6.5.438 随桥接单独保留。复制此目录时**保留符号链接**，不要跟随链接打包整个引擎。

## 版本来源

- 官方桥接：[ccch1mneyyy/dsh-Go @ 9a2c6fe](https://github.com/ccch1mneyyy/dsh-Go/tree/9a2c6fe1f1323c2e1cf013cd44e453a0ef8190f2/runtime/bridge/dsh-go-bridge)。构建时比对 `vendor/bridge-tree.txt` 的摘要及其 137 个 Git 对象。桥接源码、包声明及授权检查保持原样；保留仓库许可和依赖自带的许可文件。
- 删除转换来自既有适配器固定的 `85a757fc22078ab03baac0739eade9dda28bb1eb`。本机修改位于桥接包之外，含新版启动层、删除保护、生命周期释放和校验逻辑。
- `build.py` 只在开发副本中生成计划，不改引擎。`check` 核对 10 个引擎模块和 717 个运行文件。它是静态检查，不证明正在运行的 Web 加载了该版本。

## 热重载范围

0.0.3 取消了 0.0.2 在 Web 启动补丁中对 hmr 的禁用。插件管理器重新应用配置时，DSH 会检查链接包的文件变更。默认 root: [] 不会监听每次源码保存；移动包路径、替换宿主模块、修改预加载器仍可能要求重启。不要在交接途中更新 BC。

## 隔离回归

以下测试使用本机已安装的 BC 0.5.2；其他位置可以设置 `BC_DIR`。端到端测试只创建临时 HOME、DSH_HOME、Web profile、随机回环端口和测试会话，不发送真实模型请求。测试专用路由只在临时 profile 加载。端到端测试复制 BC，连续两次修改副本的入口标记并通过 HMR 重新组合，断言 PID 不变、标记更新且无待重启项，再验证删除和持久性。

```sh
./dsh-go-web check
python3 -B -m unittest discover -s tests -p 'test_*.py'
/usr/local/bin/node --test tests/core-faults.test.mjs tests/prototype.test.mjs
/usr/local/bin/node --test tests/e2e.test.mjs
```

操作步骤见[启用、验收与回退](docs/deployment-rollback.md)。
