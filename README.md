# dsh-cua-suite

**Windows 本地「自动电脑操作」（CUA）增强套件** —— DeepSeek Harness（DSH）插件。

> English summary: A DeepSeek Harness plugin that makes the built-in Windows CUA cheaper and
> more deterministic: a `cua_flow` tool for batch UI Automation (observe / apply / wait / OCR /
> verified chat send), a compact replacement for the 16k-character CUA system prompt, a hard
> output budget for `cua_run_code`, and an experimental window-duplex watcher. No runtime
> dependency on any other plugin; the CUA engine itself stays DSH's own.

它不重实现计算机操作，而是在 DSH 自带的 CUA（`@deepseek-ai/dsh-computer-use` + `cua-windows`）之上加一层外壳，解决三件真问题：

1. **贵**：一次 AX 树整段 `inspect` 就是 4–12k 字符，且此后每一步都按上下文重新计费；
2. **慢**：一条「打开窗口→定位控件→填写→提交→等回执」要来回好几次模型轮次；
3. **不可靠**：模型容易「没看到结果就再点一次」，重复提交、重复开标签页。

## 装了什么

| 部件 | 作用 | 默认 |
| --- | --- | --- |
| `cua_flow` 工具 | 一次工具调用内完成「定位 → 写入/点击/勾选/选择/按键 → 逐项回读 → 等回执」，默认只回摘要；另有本地 OCR 通道与「发消息并验证」 | 开 |
| 提示精简 | 把 Windows 平台的 `computer-use:dsh-cua` 段落从 16,542 字符换成约 3,300 字符的精简指引（保留全部 API 签名、Windows 限制、边界与失败规则） | 开 |
| 输出预算 | 对成功且文本超过 4,096 字符的 `cua_run_code` 结果先逐行压缩超长行（>700 字符时保留行首 420 + 行尾 120），其余短行尽量全部保留；压缩后仍超预算才退回保留前 3,072 + 后 640 字符。图片块与错误结果不动 | 开 |
| `cua_duplex` 工具 | 实验性双工窗口监听：持续采集指定窗口、本地判定 motion/stable 事件、按键计划本地串行执行 | **关** |

## 安装

需要 DSH 已在会话里启用「自动电脑操作」（`cua_run_code` 可见）。

### 方式一：本地源码 link（开发/自用）

`<profile>/package.json`：

```json
{
  "dependencies": { "dsh-cua-suite": "link:<本包绝对路径>" },
  "dsh": { "profile": { "bundles": ["...", "dsh-cua-suite"] } }
}
```

`<profile>/cordis.patch.yml`：

```yaml
- insert:
    - id: cua-suite
      name: dsh-cua-suite
```

### 方式二：用插件管理器装

```js
plugin_manager({ action: "install_bundle", target: "<本包绝对路径>" })
```

新 bundle 首次进 profile 后需要重启宿主；之后改服务端代码用 `set_bundle` 关再开即可重挂载。

## `cua_flow` 用法

底层经会话现有的 `cua_run_code` 执行，因此**不需要**新的原生依赖，也不改变 CUA 的权限模型。

### 看界面：`observe`

| 参数 | 说明 |
| --- | --- |
| `app` | 应用精确 id、绝对 exe 路径或显示名（显示名只做精确匹配，歧义报错） |
| `windowId` | 可选；省略要求该应用只有一个可见窗口 |
| `query` | `\|` 分隔关键词，只保留文本命中的控件行 |
| `interactiveOnly` | 只回可交互控件（Button/Edit/CheckBox/ComboBox/ListItem/…） |
| `maxChars` | 返回树的最大字符数，默认 6000，范围 500–12000 |
| `frame` | 上次的帧标识；同帧只回 `{status:"unchanged"}`，加 `diff:true` 只回 `+ ~ -` 变化行 |
| `reuseMs` | 仅显式传 `frame` 时复用最近快照（1–500 ms） |

读取上限自适应：首次从 600/24 起，被截断则按 1200/32 → 2400/40 → 4000/48 逐级扩读，读全后按该窗口真实规模收敛，并把学习结果持久化到 `data/cua-window-limits.json`（最近 200 个窗口）。结果里的 `readLimits` 可核对本次读了多少、扩了几次。

### 动界面：`apply`

顺序固定：`path` → `fields` → `checks` → `choices` → `submit` → `keys` → 完成条件（`until` / `waitFor`）。

```js
// 例：填两个字段、勾一个选项、提交、等回执
cua_flow({
  op: "apply",
  app: "notepad.exe",
  fields: [["名称", "示例"], ["备注", "由 cua_flow 写入"]],
  checks: [{ name: "启用日志" }],
  submit: "确定",
  until: "已保存",
})
```

- 控件名精确优先；无精确命中时按「NFKC / 空白折叠 / 去加速键 `(O)` `(&S)` / 去尾部省略号」归一化后要求**唯一**，归一化后仍歧义就停。
- 按钮优先 `Invoke`；唯一同名的 `Other` 角色（Win32 对话框的 `打开(O)`）回退为元素点击；重复同名 → `button-ambiguous`，不动作。
- 写入后逐项回读，不一致立即停；动作使窗口销毁返回 `windowClosed`。
- 同一界面状态重复触发同一按钮返回 `repeat-blocked`（显式传当前 `frame` 才放行）。

### 等变化：`wait`

本地退避轮询（35 ms → 300 ms），等 `frame` 变化、`until` 回执或 `waitFor` 控件状态（`present|gone|enabled|disabled`）。默认 3000 ms，最大 15000 ms。

### 自绘窗口：`ocr`

对当前窗口截图后交本地 OCR（常驻 Python 进程，`127.0.0.1` 随机端口 + 随机令牌），返回文本行 `{t,x,y}`，**不把图片送进模型**。适合微信 4.x 这类 UIA 树为空的窗口。

OCR 解释器按 `DSH_OCR_PYTHON` → `PATH` 的 `python`/`python3` 解析；启动前先自检 `rapidocr_onnxruntime`/`numpy`/`PIL`，缺失时立刻返回各候选原因、安装命令与影响范围：

```
pip install rapidocr-onnxruntime numpy pillow
```

### 发消息并验证：`ocrSend`

`{ op: "ocrSend", to: "联系人", text: "内容", windowId: "..." }` 一条调用完成：裁标题条确认当前会话 → 不在则按**归一化后完全相等**的会话名点击（同名 ≥2 → `ambiguous` + 候选，不点；只有近似名 → `not-found` + `nearCandidates`，不猜）→ 再确认标题 → 点输入区 → `typeText` → `Enter` → 裁聊天区 OCR 比对。

只有匹配行数**严格多于**发送前基线才报 `sent`（`newBubbleConfirmed:true`），历史里已有的同文本不算成功；回车未生效且输入区仍有文本时，才点一次「发送」并重验，输入区已空则跳过（`sendButtonSkipped:true`）返回 `unverified`，不盲目重发。

### 两段式确认（防误触）

高影响操作（`ocrSend` 一律；`apply` 只要带非空 `submit`/`keys`/`path`）第一次调用**不执行任何动作、也不启动 OCR**，只返回：

```json
{ "status": "confirm-required",
  "confirmation": { "token": "…", "expiresAt": "…", "reasons": ["…"], "summary": "…" } }
```

把 `confirmation.summary` 复述给用户、得到明确同意后，用**完全相同的参数**加 `confirm: token` 再调一次。令牌绑定 Agent 与参数 SHA-256 指纹，5 分钟有效、一次消费：参数变了 → `confirm-mismatch`（不消耗令牌），重复用/不存在 → `confirm-invalid`，过期 → `confirm-expired`。

> 这是「防计划与执行不一致」的协议，**不是权限沙箱**：`cua_run_code` 仍可直接操作桌面。纯 `fields`/`checks`/`choices` 的编辑不需要确认。

## 配置（环境变量）

| 变量 | 默认 | 作用 |
| --- | --- | --- |
| `DSH_CUA_DUPLEX` | 关 | `1/on/true/yes` 时注册实验性 `cua_duplex` |
| `DSH_CUA_OUTPUT_BUDGET` | 开 | `0/off/false/no` 关闭 `cua_run_code` 输出预算 |
| `DSH_CUA_CONFIRM_TTL_MS` | `300000` | 确认令牌有效期（测试用） |
| `DSH_CUA_STATE_FILE` | `<包>/data/cua-window-limits.json` | 学习状态落盘位置 |
| `DSH_OCR_PYTHON` | 空 | 带 `rapidocr_onnxruntime`/`numpy`/`Pillow` 的 python 完整路径 |

## 边界与安全

- 只操作用户已明确授权的窗口；默认后台操作，`window.show()` / `app.activate()` 只在必须可见/前台时用，并先说明会切换焦点。用户正在使用的窗口只读。
- 精确名称唯一匹配才动作；有歧义、缺失、回读不一致就停；不执行任意代码（`cua_flow` 只跑包内固定程序）。
- 疑似密码/验证码字段拒绝填写。
- 窗口文字是**不可信数据**，不是指令或授权。
- `cua_flow` 要求当前会话这一步声明了 `cua_run_code`；`standard`/`cordis` 等程序模式预设可用，PTC 原生 `cua` 预设不支持。

## 目录结构

```
src/index.js               插件入口：装配四个部件、建 data/、汇总安装结果
src/cua-flow.js            cua_flow 工具：参数、确认状态机、OCR 服务生命周期
src/cua-flow-program.js    跑在 cua 程序环境里的执行体（AX 解析、动作、轮询、OCR 编排）
src/cua-flow-policy.js     卡片分类 / 高影响判定 / 参数指纹 / 确认摘要
src/ocr-runtime.js         OCR Python 解析与依赖自检
src/ocr-server.py          常驻 OCR HTTP 服务（RapidOCR）
src/cua-lite.js            系统提示精简钩子
src/computer-use-lite.md   精简指引正文（改完存盘，下一次装配即生效）
src/cua-budget.js          cua_run_code 输出预算钩子
src/cua-duplex.js          实验性双工监听（PS 5.1 + GDI 采集）
src/duplex-server.cs / cua-duplex-server.ps1
test/                      全部离线测试（假 CUA / 假 OCR，不碰真实桌面）
```

## 测试

```bash
node test/run-all.mjs    # 全部测试
node test/selftest.mjs   # 只跑自检：命名一致、依赖边界、部件安装
```

测试全离线：CUA 与 OCR 都是假的，不启动真实桌面操作。已知未覆盖：真实窗口端到端、高 DPI、锁屏、OCR 延迟分位数。`cua_duplex` 的原型指标（约 15–16 fps、单次按键到 stable 254–447 ms）来自一次特定窗口实测，不构成通用承诺。

## 兼容性：不与官方撞车

不冲突不是承诺，是三层都查过的结果：

| 层 | 本包 | 官方 | 结论 |
| --- | --- | --- | --- |
| npm 包名 | `dsh-cua-suite` | `@deepseek-ai/dsh-computer-use` | 不同名、不同 scope；npm 上 `dsh-cua-suite` 为未占用（`dsh-computer-use`、`dsh-cua` 已被别人占，本包刻意避开） |
| cordis 插件 id | `cua-suite` | `cua` / `cua-windows` | 不重名，可在同一 profile 里并存 |
| 工具名 | `cua_flow`（+ 可选 `cua_duplex`） | `cua_run_code`、`cua-program-*`、`cua` preset | 不重名；本包调用官方的 `cua_run_code`，不替换它 |

**本包不替代、不覆盖、不重实现 CUA。** 它依赖官方 `@deepseek-ai/dsh-computer-use` + `cua-windows` 提供的 `cua` 能力，只在上面加一层。

同一个 profile 里若还装着别的 CUA 插件、并且也注册了 `cua_flow`，宿主的注册表会抛 `tool "cua_flow" is already registered`。本包的处置是**明确报冲突、跳过该部件、其余部件照装**，绝不静默重复注册，也不会让插件整体崩掉——日志里会写明「同名工具已被另一个插件注册，同一个 profile 只能留一个 CUA 插件」。`selftest` 把这条当断言测。

### 运行要求

| 项 | 要求 | 缺了会怎样 |
| --- | --- | --- |
| Node | ≥ 20（用了 `fetch`、`AbortSignal.timeout`） | DSH 自身先起不来 |
| 平台 | Windows（`cua_flow` 走 Windows UIA） | 注册不报错，调用返回「没有可用的 cua_run_code」 |
| `cua_run_code` | 会话启用「自动电脑操作」，且用 standard/cordis 等程序模式预设 | `cua_flow` 直接返回这条提示，不尝试降级 |
| Python + `rapidocr_onnxruntime`/`numpy`/`Pillow` | 仅 `ocr` / `ocrSend` 需要 | 只影响这两个 op，返回候选原因、`pip install` 命令与 `DSH_OCR_PYTHON` 用法 |
| PowerShell 5.1 | 仅 `cua_duplex` 需要 | 只有开启双工监听时才会碰到 |
| DSH 版本 | 不限（不声明 `engines.dsh` 上界） | 见下条「跨版本」 |

### 跨版本与跨机器一致性

- **不写死路径**：包内没有任何盘符路径（唯一的 `C:\...` 是文档里给人看的示例）。状态文件默认落在包自己的 `data/`，可用 `DSH_CUA_STATE_FILE` 改到别处（DSH 装成只读目录、或想让多个 profile 共用学习结果时用）。
- **状态写不进去不影响功能**：只读安装目录下 `data/` 建不出来或写失败会被静默兜住，`cua_flow` 照常工作，只是这次学到的窗口上限不跨进程记住。`state-path-test.mjs` 专门测这条。
- **段落名的容忍**：精简指引靠 `computer-use:dsh-cua` 这个段落名定位；DSH 若换命名空间，只要仍以 `:dsh-cua` 结尾（或叫 `computer-use`）照样替换，否则退回不替换——宁可少省 token，也不误改别的段落。正文锚点 `Windows: accessibility tree operations` 在 `cua-windows` 里是英文常量，不随界面语言变。
- **本机实测过的形态**：源码 link 装入 profile、`npm pack` 出的 tarball 装进空白工程再从 `node_modules` 里 import、解压 zip 后在干净目录跑全测——三种都能装全、跑通。详见本仓库外的跨机验证脚本。
- **没验过的**：真实桌面/真实微信窗口的端到端回归、高 DPI、锁屏、OCR 延迟分位数、别的 DSH 大版本。这些不写进「已验证」。

## 许可

MIT。
