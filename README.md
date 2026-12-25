# @weibaohui/dsh-git-server

[![DSH plugin](https://img.shields.io/badge/dsh-plugin-green)](https://github.com/topics/dsh-plugin)
[![npm version](https://img.shields.io/npm/v/@weibaohui/dsh-git-server)](https://www.npmjs.com/package/@weibaohui/dsh-git-server)

**Git 服务器插件**：把一套完整的自助 Git 服务装进 dsh——HTTP clone/push、工单、PR、wiki、发版、标签、里程碑、webhook 全功能，网页侧全程是 dsh 原生界面，账号可复用 user-management。

<video src="docs/demo-tour.webm" controls muted playsinline width="100%"></video>

## 核心功能

- **完整自助 Git 服务**：HTTP clone/push 开箱即用，仓库/工单/PR/wiki/发版/标签/里程碑一条龙，崩溃自动拉起
- **dsh 原生管理页**：侧栏底部「Git」进全屏页——建仓（或从 URL 导入/镜像）删仓/克隆地址，仓库浏览多标签（文件树+语法高亮、提交历史、分支、工单、PR、Wiki、发版、标签、里程碑、设置）；React + dsh 主题（亮暗自动跟随）、zh/en 双语
- **协作闭环**：通知中心（评论/指派/@提及未读 + 侧栏角标）、跨仓库「我的工单/PR」聚合、PR 评审（通过/请求修改）、`fixes #N` push 自动关单、提交与工单互相跳转
- **工程能力**：分支保护（禁删/禁强推）、协作者只读/可写/管理三档、发版二进制附件、仓库内代码搜索、webhook 测试投递与投递记录、文件永久链接深链
- **账号打通**：账户来源 = [user-management](https://github.com/weibaohui/user-management)（必装）——git 凭据与页面登录均走 user-management 校验，免另记一套账号；网页注册关闭，账号只由 dsh 管理
- **一键启停**：启用/停用/端口/数据目录全在设置页，改完即生效
- **局域网 git**：默认监听 `0.0.0.0`，局域网内机器可直接 `git clone/push`
- **数据自持**：数据目录 = 仓库 + 数据库 + 日志，备份整个目录即备份全部

## 安装

本插件依赖 [user-management](https://github.com/weibaohui/user-management) 提供登录与账户，必须先装：

```bash
dsh plugin --profile web add @weibaohui/user-management -w
dsh plugin --profile web add @weibaohui/dsh-git-server -w
```

装完重启 `dsh web` 即生效。

## 使用

1. 打开 Web UI → **设置 → Git 服务器**——**默认已启用**（监听 `0.0.0.0:3400`，无需勾选；要停用在设置页取消勾选），可在此改端口/数据目录/查看 `root` 密码
2. 侧栏底部点「**Git**」进全屏管理页：新建仓库（或导入已有），照常开发
3. `git clone/push` 走子进程端口，凭据用 user-management 的用户名密码：

   ```sh
   git clone http://127.0.0.1:3400/root/drill-repo.git
   cd drill-repo && git checkout -b feature && ... && git push origin feature
   ```

4. 仓库浏览、工单、PR、wiki、发版、标签、里程碑等日常操作全部在原生管理页完成

## 联系我 :飞书群

![link](https://foruda.gitee.com/images/1774880015525784725/4fd67005_77493.png "link")

## 版本兼容性

本插件与 [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness)（`@deepseek-ai/dsh`）的版本对应关系：

| 插件版本 | 适配 dsh 版本 | 备注 |
|---------|--------------|------|
| 0.3.2 | 0.3.0-rc.4 | 2026-12-25 修复 issue #5：npm 发布包缺 `server/src/db/schema.sql` 导致 ts-gogs 启动 ENOENT 崩溃循环；`build:server` 复制运行期 SQL 到 `server/dist/db/`，新增真实 `npm pack` 冒烟测试 |
| 0.3.1 | 0.3.0-rc.4 | 2026-12-25 修复 issue #3：消除启动首次 spawn 旧端口（3400）竞态与 EADDRINUSE/crashes:1（volatile 配置拆包 + reconcile 串行合并 + 卸载 disposed）；新增 better-sqlite3 native 依赖启动前自检（ABI/arch + 错误首行 + `npm rebuild better-sqlite3` 指引）并反映到 `/api/status` |
| 0.3.0 | 0.2.2-rc.5 / 0.3.0-rc.4 / 0.3.0-rc.5 | 2026-12-25 修复 issue #1：旧宿主保留 `requestRejection` 回退，新宿主 `auth: 'required'` + owner peer；拒绝统一返回非空 JSON，`connection` 访问/调用异常 fail-closed 403；旧宿主 401/403/503 状态码语义不变 |
| 0.2.3 | 0.1.7-rc.2 | 当前版本；修复 Config 降级导出 null——宿主 settings schema() 不排除 null，会炸 settings.describe() 拖垮整份设置文档（同 dsh-continue#4） |
| 0.2.0 | 0.1.7-rc.2 | 已在 @deepseek-ai/dsh@0.1.7-rc.2 下验证运行 |
| 0.1.3 | 0.1.7-rc.2 | 已在 @deepseek-ai/dsh@0.1.7-rc.2 下验证运行 |

> **发版约定**：每次发布新版本时，请在上表追加一行，记录该插件版本实际验证所用的 `@deepseek-ai/dsh` 版本。`package.json` 的 `engines.dsh` 声明最低支持版本；本表记录实际验证版本，二者配合使用。

## 功能巡览

<video src="docs/feature-tour.webm" controls muted playsinline width="100%"></video>

<details>
<summary><b>逐页截图（点击展开）</b></summary>

### 主页

| 仓库列表 | 从 URL 导入/镜像 |
|---|---|
| ![主页](https://cdn.jsdelivr.net/gh/weibaohui/dsh-git-server@main/docs/home.png) | ![导入](https://cdn.jsdelivr.net/gh/weibaohui/dsh-git-server@main/docs/import-repo.png) |

### 代码浏览

| 文件树+README | 语法高亮 | Blame | 文件历史 | 空仓库推送引导 |
|---|---|---|---|---|
| ![文件树](https://cdn.jsdelivr.net/gh/weibaohui/dsh-git-server@main/docs/repo-files.png) | ![高亮](https://cdn.jsdelivr.net/gh/weibaohui/dsh-git-server@main/docs/file-highlight.png) | ![blame](https://cdn.jsdelivr.net/gh/weibaohui/dsh-git-server@main/docs/blame.png) | ![历史](https://cdn.jsdelivr.net/gh/weibaohui/dsh-git-server@main/docs/file-history.png) | ![空仓库](https://cdn.jsdelivr.net/gh/weibaohui/dsh-git-server@main/docs/empty-repo-guide.png) |

| 提交历史 | 提交 diff | 仓库内代码搜索 |
|---|---|---|
| ![提交](https://cdn.jsdelivr.net/gh/weibaohui/dsh-git-server@main/docs/commits.png) | ![diff](https://cdn.jsdelivr.net/gh/weibaohui/dsh-git-server@main/docs/commit-diff.png) | ![搜索](https://cdn.jsdelivr.net/gh/weibaohui/dsh-git-server@main/docs/code-search.png) |

| 分支概况 | 分支与标签 |
|---|---|
| ![分支](https://cdn.jsdelivr.net/gh/weibaohui/dsh-git-server@main/docs/branches.png) | ![分支标签](https://cdn.jsdelivr.net/gh/weibaohui/dsh-git-server@main/docs/branches-all.png) |

### 工单 / PR / 协作

| 工单列表 | 工单详情 | 新工单 |
|---|---|---|
| ![工单](https://cdn.jsdelivr.net/gh/weibaohui/dsh-git-server@main/docs/issues.png) | ![工单详情](https://cdn.jsdelivr.net/gh/weibaohui/dsh-git-server@main/docs/issue-detail.png) | ![新工单](https://cdn.jsdelivr.net/gh/weibaohui/dsh-git-server@main/docs/new-issue.png) |

| 标签管理 | 里程碑 | PR 列表 |
|---|---|---|
| ![标签](https://cdn.jsdelivr.net/gh/weibaohui/dsh-git-server@main/docs/labels.png) | ![里程碑](https://cdn.jsdelivr.net/gh/weibaohui/dsh-git-server@main/docs/milestones.png) | ![PR](https://cdn.jsdelivr.net/gh/weibaohui/dsh-git-server@main/docs/pulls.png) |

| PR 评审与合并 | 已合并 PR（评审记录） |
|---|---|
| ![PR评审](https://cdn.jsdelivr.net/gh/weibaohui/dsh-git-server@main/docs/pr-open.png) | ![PR已合并](https://cdn.jsdelivr.net/gh/weibaohui/dsh-git-server@main/docs/pr-merged.png) |

| 通知中心 | 我的工单聚合 | 星标/复刻弹层 |
|---|---|---|
| ![通知](https://cdn.jsdelivr.net/gh/weibaohui/dsh-git-server@main/docs/notifications.png) | ![我的工单](https://cdn.jsdelivr.net/gh/weibaohui/dsh-git-server@main/docs/my-issues.png) | ![星标](https://cdn.jsdelivr.net/gh/weibaohui/dsh-git-server@main/docs/star-popup.png) |

### Wiki / 发版

| Wiki 页面 | 发版（含二进制附件） |
|---|---|
| ![wiki](https://cdn.jsdelivr.net/gh/weibaohui/dsh-git-server@main/docs/wiki.png) | ![发版](https://cdn.jsdelivr.net/gh/weibaohui/dsh-git-server@main/docs/releases.png) |

### 仓库设置

| 协作者（三档权限） | 分支保护 | Webhook 与投递记录 | 镜像同步 | 危险区域 |
|---|---|---|---|---|
| ![协作者](https://cdn.jsdelivr.net/gh/weibaohui/dsh-git-server@main/docs/settings-collaborators.png) | ![分支保护](https://cdn.jsdelivr.net/gh/weibaohui/dsh-git-server@main/docs/settings-branch-protection.png) | ![webhook](https://cdn.jsdelivr.net/gh/weibaohui/dsh-git-server@main/docs/settings-webhooks.png) | ![镜像](https://cdn.jsdelivr.net/gh/weibaohui/dsh-git-server@main/docs/settings-mirror.png) | ![危险区域](https://cdn.jsdelivr.net/gh/weibaohui/dsh-git-server@main/docs/settings-danger.png) |

### 全局页面

| 探索 | 组织 | 用户主页 | 管理面板 |
|---|---|---|---|
| ![探索](https://cdn.jsdelivr.net/gh/weibaohui/dsh-git-server@main/docs/explore.png) | ![组织](https://cdn.jsdelivr.net/gh/weibaohui/dsh-git-server@main/docs/org.png) | ![用户](https://cdn.jsdelivr.net/gh/weibaohui/dsh-git-server@main/docs/profile.png) | ![管理](https://cdn.jsdelivr.net/gh/weibaohui/dsh-git-server@main/docs/admin.png) |

</details>
