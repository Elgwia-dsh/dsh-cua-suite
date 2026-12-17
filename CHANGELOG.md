# 变更记录

## 1.0.0 —— 首个独立版本

由内部插件 0.4.4 的 CUA 部分拆出，独立成包，与宿主规则/文档类插件完全脱钩：

- **独立**：不再包含任何规则文档、面板、Web 端点、工具组管理、preset 白名单代码；`src/` 只依赖 node 内置模块与包内相对路径，零第三方依赖、零插件间依赖。
- **入口收敛**：`src/index.js` 只装配四个部件（`cua_flow` / 提示精简 / 输出预算 / `cua_duplex`），单部件失败不影响其余部件；启动时自动创建 `data/`。
- **`cua_duplex` 默认关闭**：改用 `DSH_CUA_DUPLEX=1` 显式开启（原先靠另一插件的工具组隐藏，本包不再假设它存在）。开启时固定多约 2,500 字符工具声明开销。
- **状态路径可配**：学习状态默认落 `<包>/data/cua-window-limits.json`，可用 `DSH_CUA_STATE_FILE` 改位置；只读安装目录下写失败会静默降级，不影响功能。
- **命名**：包名 `dsh-cua-suite`，插件 id `cua-suite`，日志前缀 `[dsh-cua-suite]` / `[cua_flow]` / `[cua_duplex]`。
- **测试**：7 个既有离线测试原样迁入，新增 `test/selftest.mjs`（命名三处一致、发布清单完整、无内部插件残留、依赖边界、部件安装与卸载）与 `test/run-all.mjs`。
- **发布前加固（同一版本内，未单独发版）**：
  - 同名工具冲突显式化：注册撞车时不再只是「安装失败」，而是标记 `conflict` 并说明「同一个 profile 只能留一个 CUA 插件」，其余部件照装；`selftest` 用会抛 `already registered` 的假 ctx 断言这一点。
  - 精简指引的段落名容忍 `:dsh-cua` 结尾与 `computer-use` 两种写法，避免 DSH 换命名空间后静默失效；provider 不是 `dsh-cua` 的段落仍不接管（`cua-lite-test` 覆盖）。
  - 新增 `test/state-path-test.mjs`：可写目录持久化、目录不存在时静默降级、未传 `statePath` 不碰磁盘、跨进程恢复学习值并累加统计。
  - `package.json` 补 `./package.json` 导出（工具链常读），`main` 与 `exports["."]` 一致性纳入自检。
  - 跨机验证：真实 `npm pack` tarball 装进空白工程，从 `node_modules` 里 import 后跑通安装、精简指引、输出预算、OCR 缺失降级四条路径。

### 沿用的能力（来自 0.3.0–0.4.4）

- `cua_flow` 六个 op：`observe` / `apply` / `wait` / `status` / `ocr` / `ocrSend`；
- 自适应 AX 读取上限 + 跨进程持久化学习值、连接缓存、控件名归一化、`waitFor`/`checks`/`choices`/`keys`/`windowClosed`/`interactiveOnly`+`diff`；
- 常驻本地 OCR 服务与可移植的 Python 解析/自检；
- `ocrSend` 的精确联系人匹配、标题条核对、新气泡计数验证、发送按钮前置条件；
- 卡片分类与高影响操作两段式一次性确认（令牌绑定 Agent + 参数指纹）；
- CUA 系统提示精简（约 3,100 字符）与 `cua_run_code` 输出预算；
- 实验性 `cua_duplex`（PS 5.1 + GDI 采集、motion/stable 事件、本地按键计划）。
