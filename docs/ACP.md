# 在 JetBrains IDE 里通过 ACP 使用 NarraFork

NarraFork 可作为一个 **ACP（Agent Client Protocol）agent** 运行。
桥进程不自己开库、不监听端口，它把编辑器的请求转发给**已经在运行的** NarraFork 实例。

> 最省事的做法：打开 **设置 → ACP 接入**，页面上有当前实例的启动命令、参数与令牌，
> 每项都能一键复制。下面只是同样的信息，用于页面打不开时的手工配置。

---

## 一、关于那个令牌文件

`%USERPROFILE%\.narrafork\acp-token`（非 Windows：`~/.narrafork/acp-token`）是
**桥进程访问本机实例的凭据**，由 NarraFork 服务在首次启动时自动生成，不需要你手工创建。

它解决的问题是：编辑器拉起的 `--acp` 进程没有浏览器会话，不能像网页那样登录。
有了这个本机文件，桥进程就能证明"我是这台机器上的同一个人"，而不需要你把账号密码
或浏览器令牌抄进编辑器配置。

- 只对**回环地址**有效（非本机来源即使拿到令牌也会被拒）
- 文件权限 0600，只该被你自己读到
- 等价于本机管理员权限，**不要贴到公开的地方**
- 想作废它：设置 → ACP 接入 → 重新生成；旧令牌立即失效

---

## 二、两份编辑器配置

### 方案 A：用源码跑（改完代码立刻生效）

```
名称: NarraFork
命令: C:\Users\Admin\AppData\Local\pnpm\bin\bun.exe
参数: server/index.ts --acp
工作目录: D:\ProjectsR\narrafork-private
```

> 命令字段用 bun.exe 的绝对路径（`where bun` 可查），不要依赖 IDE 的 PATH。

### 方案 B：用构建出来的 exe 跑（分发给别人时用这个）

```
名称: NarraFork
命令: <安装位置>\narrafork-<版本>-windows-x64.exe
参数: --acp
工作目录: 留空（IDE 会通过 session/new 的 cwd 指定项目）
```

> 版本号以实际产物为准。仓库内的构建产物在 `dist/`。

---

## 三、前置条件（缺少会报错，且有明确提示）

1. **NarraFork 实例正在运行**。桥进程是它的客户端，不是替代品。
2. **服务端已经重启过一次**（带 ACP 支持的新代码）。首次启动会写出凭据文件：

   ```
   %USERPROFILE%\.narrafork\acp-token
   ```

   没有这个文件 = 服务仍是旧版本，重启一次服务即可。它是 0600 权限的文件，
   **不需要你把任何令牌抄进 IDE 配置**。

3. 实例里至少有一个账户（网页端完成过初始化）。桥进程以**实例管理员**身份工作。

---

## 三、实例不在默认端口时

桥进程默认按设置里的 `host`/`port` 拼出回环地址。如果实例跑在别的端口：

```
参数: --acp --url=http://127.0.0.1:端口
```

监听在 `0.0.0.0` 时会自动改连 `127.0.0.1`，不需要手动指定。

---

## 四、IDEA 侧配置位置

JetBrains 各版本的 ACP 入口不一致（官方文档对这块覆盖不稳定），原则只有一条：
**新建一个 ACP agent，把上面的命令填进去，工作目录留空或指向项目根**。
IDE 会通过 `session/new` 的 `cwd` 告诉桥进程该在哪个项目里工作。

如果 IDEA 要求填 JSON 形态的配置，大致是：

```json
{
  "name": "NarraFork",
  "command": "C:\\Users\\Admin\\AppData\\Local\\pnpm\\bin\\bun.exe",
  "args": ["server/index.ts", "--acp"],
  "env": {}
}
```

---

## 五、能做什么 / 现在不支持什么

已支持：

- `initialize`（协议 v1，命中官方 schema）
- `session/new`（一个 ACP 会话 = 一个 NarraFork narrator，cwd 即项目目录）
- `session/prompt`（发文本，流式增量转成 `session/update`）
- `session/cancel`（中断当前回合，返回 `cancelled`）
- 工具调用展示：`tool_call` / `tool_call_update`（含 `kind`、状态、输出）
- 思考过程：`agent_thought_chunk`

尚未实现（`initialize` 里已如实声明为不支持，编辑器不会据此发请求）：

- `session/load`、`session/resume`、`session/list`、`session/delete`
- ACP 的 `fs/*` 与 `terminal/*` —— NarraFork 用自己的执行后端，不需要编辑器再提供文件与终端
- `session/request_permission`：权限沿用 NarraFork 自己的模式设置，不在 IDE 里弹 ACP 授权卡片

---

## 六、排查

日志走 **stderr**（stdout 被协议独占，这是 ACP 硬性要求），IDE 的日志面板能看到。

手动验证桥进程是否正常：

```bash
# 终端里直接跑（在项目根目录）
C:\Users\Admin\AppData\Local\pnpm\bin\bun.exe server/index.ts --acp
```

然后粘贴这一行回车：

```json
{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":1}}
```

立刻会回一行带 `"protocolVersion":1` 的 JSON —— 说明桥进程与凭据都正常。

常见失败：

| 现象 | 原因 |
| --- | --- |
| `找不到 ACP 令牌` | 服务端没重启过；或 `NARRAFORK_HOME` 与服务的不是同一个 |
| `NarraFork 实例还没有任何账户` | 先到网页端完成初始化 |
| 连接被拒 | 实例没在运行，或端口非默认值（用 `--url` 指定） |
| 发消息后 IDE 一直转圈 | 看实例日志是否有 `DefaultModelNotConfiguredError` —— 需要先在 设置 → 模型 里配置默认模型 |
