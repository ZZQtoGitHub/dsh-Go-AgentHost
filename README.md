# repo-git · 独立的 GitHub 分仓管理工具

这是 `dsh-Go-AgentHost` 的独立工具分支，不需要启动、安装或修改 AgentHost。这里只有通用程序、说明、安装脚本和离线测试，不带原机器的仓库清单、账号配置、PAT、密文或解锁口令。**拉代码不会迁移授权。** 每个环境、每个仓库都需要单独授权。

从原有分仓工具迁移时注意：这里用 `OWNER/REPO` 而不是预置仓库简称，`push` 默认只预演。先核对 `repo-git push --help` 中有 `--confirm`，不要把旧版命令当作预演执行。与 Agent 协作可参考 [AGENTS.md](AGENTS.md)，安装器不会修改其他工作区的规则。

## 从新机器开始

适用：可信的 Linux 用户环境，系统 Git 在 `/usr/bin/git`（建议 2.43 或更新版本），Python 3.10+、`venv`、pip、CA 证书。安装程序用独立的虚拟环境安装 `cryptography>=43` 的二进制包，不修改系统 Python。请使用可信软件源；不要以额外的管理员权限运行。

```sh
git clone --single-branch --branch repo-git --depth 1 \
  https://github.com/ZZQtoGitHub/dsh-Go-AgentHost.git repo-git-tools
cd repo-git-tools
# 先审阅来源、提交、安装脚本和 Python 程序，再运行：
sh install.sh
export PATH="$HOME/.local/bin:$PATH"
repo-git status
```

若工具仓库为私有，首次克隆请先通过可信的本机 Git 登录方式取得读取权限，或从已授权机器导出本分支的纯源码。不要在 URL、命令行、环境变量、聊天、工单、日志或脚本里填写 PAT。安装工具与管理你自己的项目是两件独立的事。

### 管理一个已有仓库

1. 在 GitHub 创建**只选这一个仓库**的 fine-grained PAT，设置过期时间。只读使用 Contents 读取权限；需要推送才授予 Contents 写入。修改工作流、组织审批、分支保护等另按实际需求处理，不默认申请宽权限。
2. 在你自己控制的交互终端执行以下命令，按隐藏提示录入。用真实仓库名替换示例 `OWNER/REPO`，命令里没有 PAT。默认每个仓库使用独立的加密记录；建议用密码管理器生成强解锁口令，和 PAT 分开保管。

```sh
repo-git setup OWNER/REPO
repo-git status OWNER/REPO
repo-git check OWNER/REPO
```

3. 新机器尚无代码时，在项目父目录执行 `repo-git clone OWNER/REPO`；指定单个分支可追加 `--branch main`。已有工作树则直接进入，不必再克隆。需要一个标准的 `https://github.com/OWNER/REPO.git` 类型 origin。仓库名不区分大小写，实际请求会规范化为小写。允许保留独立的 upstream，但不会对它发送认证。
4. 在目标工作树中同步或推送：

```sh
repo-git fetch main                  # 只更新 origin/main，不改本地 main 或工作区
git status --short --branch
git log --oneline origin/main..HEAD
git diff --stat origin/main...HEAD
git diff origin/main...HEAD          # 在本机审查，不把未筛选输出送入聊天
repo-git push main                   # 仅预演，显示目标、分支、完整提交
# 确认差异、授权和目标后，按上一步输出原样追加 --confirm 参数：
# repo-git push main --confirm owner/repo:main@完整提交编号
```

新分支没有 `origin/分支` 时，先自行选定审查基线，不要把不存在的远端跟踪分支当成无差异。只推送**当前分支的已提交内容**，不自动暂存、提交或合并。实推会再次预演，核对本地目标和 HEAD，只更新同名分支，不强推、不跟随标签、不递归推子模块，并回读远端提交。预演不能代替服务端最终权限检查，也不能消除并发修改。网络中断或回读失败时，先核对远端状态再决定是否重试。

### 授权生命周期

| 命令 | 行为 |
| --- | --- |
| `repo-git status [OWNER/REPO]` | 仅检查本地记录、权限和存储方式，不解锁、不联网。 |
| `repo-git setup OWNER/REPO` | 新增授权，拒绝覆盖。口令至少 12 个字符，默认使用 scrypt 和 AES-256-GCM，随机盐及 nonce，密文绑定仓库标识。 |
| `repo-git rotate OWNER/REPO` | 用新 PAT 原子替换本机记录，保留存储方式。加密模式同时设置新口令。新记录可用后在 GitHub 撤销旧 PAT。 |
| `repo-git forget OWNER/REPO` | 重输仓库名后移除本机记录，不会从 GitHub 撤销授权，也不保证物理介质抹除。 |
| `repo-git check OWNER/REPO` | 仅查询远端 HEAD。公开仓库可能匿名可读，成功不等于 PAT 有效或具备写权限。 |

丢失口令无法解密旧记录；可以在 GitHub 撤销旧 PAT 后用 `rotate` 重新录入。怀疑泄露时优先在 GitHub 撤销，不要只清理本机。切换存储模式需先 `forget` 再 `setup`。

**需要无人值守时**：默认加密模式每次联网都要人在可信终端解锁；不会把口令交给 Agent。确需沿用原来分仓文件的非交互用法，可在独占、受信任的系统账号下自行执行 `repo-git setup OWNER/REPO --local-plaintext`，仍只接受终端隐藏录入。该选项在本地以**明文**保存，目录 0700、文件 0600，不防同用户进程、管理员、备份或磁盘泄露。不要在共享账号或不受信任的 Agent 环境启用。程序不会自动选择、降级或迁移到该模式。

## 隔离边界

- 新工具与原机器入口隔离，不导入旧授权，不使用全局 credential helper、模型上下文、代理环境、`.netrc` 或其他仓库的记录回退。系统 Git、Python、安装目录、用户主目录及操作的源码仓库必须可信。不要在启用终端录制的环境中录入。
- 只接受 GitHub HTTPS；拒绝内嵌身份、多地址、读写目标不一致或本地 URL 改写。网络 Git 使用隔离目录、最小环境、TLS 校验、禁重定向和禁钩子；认证助手仅对协议、主机、仓库路径完全匹配的 `get` 读取一次性匿名管道。没有导出 PAT 的命令。Git 原始错误不会回显。
- `fetch` 先取到隔离仓库，再无凭据地同步跟踪分支。`push` 只借用本地 Git 对象，使用隔离的分支引用。常规工作树和关联工作树均以实际 origin 为准；不同分支不是不同的 PAT 隔离单位。支持 SHA-1 和 SHA-256 Git 对象格式。分支名限 ASCII 字母、数字、下划线及内部的 `.`、`-`、`/`，并须通过 Git 分支校验。
- 这里的预演是 Git 传输预演，**不扫描提交是否夹带秘密**。工具不会把自己的授权写入项目，也无法代替你检查源码、历史、构建产物、终端记录或其他程序。禁用本地钩子意味着如需 LFS、签名检查或 pre-push 检查，必须另外安排。工具不提供任意 Git 透传、GitHub API、发布、强推或自动授权能力。
- 不承诺抵御被控制的本机、同用户调试器或恶意依赖。解锁时数据短暂存在于进程内存和认证管道。禁止把主目录作为 Git 仓库整体提交或把本地状态打包迁移。

## 验证和更新

在纯源码目录运行以下测试（需要允许本地回环监听）。使用随机测试值、临时主目录、自签发回环 HTTPS 证书和 `git http-backend`，无需 GitHub 账户，不请求真实远端：

```sh
"$HOME/.local/share/repo-git-v1/venv/bin/python" -IB test_repo_git.py -v
```

安装器拒绝覆盖已有程序。更新时先审查新提交并跑测试，确认无操作在执行，备份已安装的**程序文件**，再用 `install -m 600 repo_git.py "$HOME/.local/share/repo-git-v1/repo_git.py"` 更新同版格式程序。若需刷新依赖，独立升级该虚拟环境后重新运行测试。不要复制主目录或授权数据到仓库。卸载程序不会撤销 GitHub 授权；先按需逐仓 `forget` 并在 GitHub 撤销，再移除自己安装的启动链接与程序目录。
