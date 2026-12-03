# TypeScript 迁移验证（2026-12-02—03）

## 结果与范围

仓库内维护的 9 个 JavaScript / CommonJS 源文件已迁移为 TypeScript，原有未提交的功能与性能重构保留。源码盘点排除依赖、Git 元数据、编译产物及 VS Code 测试运行时后，没有剩余的自有 `.js` / `.cjs` / `.mjs` 文件。Node 与 VS Code 仍执行编译生成的 JavaScript。

| 原入口 | TypeScript 源码 | 执行产物 |
| --- | --- | --- |
| `build/node-extension.webpack.config.js` | `build/node-extension.webpack.config.ts` | `out-tools/build/node-extension.webpack.config.js` |
| `scripts/copy-katex.js` | `scripts/copy-katex.ts` | `out-tools/scripts/copy-katex.js` |
| `scripts/benchmark-startup.cjs` | `scripts/benchmark-startup.ts` | `out-tools/scripts/benchmark-startup.js` |
| `scripts/run-host-tests.cjs` | `scripts/run-host-tests.ts` | `out-tools/scripts/run-host-tests.js` |
| `assets/runner.cjs` | `assets/runner.ts` | `dist/compat-runner.js` |
| `emacs/bridge.cjs` | `emacs/bridge.ts` | `dist/emacs-bridge.js`，打包入口为 `emacs/main.ts` |
| `emacs/test/bridge.test.cjs` | `emacs/test/bridge.test.ts` | `out-tools/emacs/test/bridge.test.js` |
| `smoke-test.js` | `smoke-test.ts` | `out-tools/smoke-test.js` |
| `test-weblogin.js` | `test-weblogin.ts` | `out-tools/test-weblogin.js` |

TypeScript 锁定为 5.9.3，Node 类型锁定为 18.19.130，已同步 `yarn.lock`。扩展与工具项目使用 `strict: true`；`useUnknownInCatchVariables: false` 保持旧编译器的 catch 语义，没有使用 `ts-nocheck`。升级后暴露的 Map 迭代器空值已显式处理，工具项目显式加载现有 Cheerio 类型。

`tsconfig.json` 只包含 `src/`，`tsconfig.tools.json` 统一编译构建配置、工具、Emacs 服务及相关测试。工具不再在运行时转译 TypeScript。Emacs bundle 使用独立入口启动 JSON 服务，外置同一个 `emacs-vscode.js` shim，避免 webpack alias 干扰 VS Code 类型解析。

兼容 C/C++ 运行器为非 ASCII 源码名生成稳定的 ASCII 可执行文件名，修复本机 MinGW 对中文输出名的编码问题，仍读取源码同名 `.in`。网络与浏览器脚本分别要求 `--live`、`--browser`，额外错误认证探测要求 `--auth-probe`。

## 验证

| 检查 | 本次结果 |
| --- | --- |
| `npm run check:types` | 扩展与工具项目均通过 |
| `npm run test:core` | 114 passing，含七语言真实本地编译 / 运行与 22 项重构回归 |
| `npm run test:emacs` | 12 passed、0 skipped，含 Windows DPAPI |
| `npm run test:tooling` | 7 passed，含源码盘点、参数保护、独立 Emacs CLI、中文 C++ 路径与 `.in` |
| Emacs ERT | 7 passed，0 unexpected |
| `npm run lint` | 0 errors，165 warnings |
| 活跃 LSP | 17 个迁移及相关源码文件，0 diagnostics；全部 clean，无 unsupported / inconclusive |
| 生产构建 | extension / emacs 均成功，各有 4 项相同的 Puppeteer 依赖警告 |
| VSIX 内容检查 | 25 个分发 `dist` 文件逐文件 SHA-256 与构建产物相同，无源码、map、node_modules 或 out-tools |
| 解包 VSIX 工具回归 | 再次使用包内 `dist` 跑 7 项工具测试，全部通过 |
| 解包 VSIX · 链接模式宿主 | `PRACTICE_HOST_PASS`，exit 0 |
| 解包 VSIX · 账号模式宿主 | `SUBMISSION_RESTRICTIONS_HOST_PASS`、`SAVED_ACCOUNT_HOST_PASS`、`NESTED_FOLDER_HOST_PASS`、`ACCOUNT_HOST_PASS`，exit 0 |
| `git diff --check` | 通过 |

独立 CLI 回归将 `dist` 复制到带中文与空格的临时目录，不提供 `node_modules` 或 TypeScript，实际完成 hello、初始化、JSON 导入、JavaScript 样例运行及错误协议验证。

Emacs ERT 原有一项检查加载本机用户配置；该配置已指向独立 Emacs 仓库，导致当前仓库测试依赖外部状态。现改为在临时 keymap / hook 中验证文档中的接入方式，没有修改用户配置。

宿主测试使用真实本机 VS Code、临时用户配置与工作区。测试 harness 放在解包扩展的 `out` 下，以共用扩展专属 VS Code API；不改变包内 `dist` 和 manifest，不提供 checkout 的 `node_modules`。账号与评测后端使用 fixture，不涉及真实账号上传。

## 交付物

- 文件：`oj-assistant-plus-typescript-20261203.vsix`
- 大小：1,790,496 bytes，87 个 ZIP 条目（85 个 extension 文件与 2 个 VSIX 元数据文件）。
- SHA-256：`2C93F5A0DD379C68C8EE0DD13229322743F9C05D704132D97E5EE19000183FEC`
- 原 `oj-assistant-plus-refactor-20261202.vsix` 保留；其历史测量见 [原重构报告](refactor-verification-20261202.md)。本次没有重新宣称性能基准改善。

## 复现入口

```powershell
npm run check:types
npm run test:core
npm run test:emacs
npm run test:tooling
npm run lint
emacs -Q --batch -L emacs -l emacs/test/oj-assistant-tests.el -f ert-run-tests-batch-and-exit
$env:OJ_VSCODE_PATH = 'D:/Microsoft VS Code/Code.exe'
npm run test:host
npx --yes @vscode/vsce package --no-dependencies --out oj-assistant-plus-typescript-20261203.vsix
```

解包验证时将编译后的 `out` 复制到临时扩展目录；下列目录仅用于测试：

```powershell
$env:OJ_EXTENSION_PATH = '<解包目录>/extension'
$env:OJ_HOST_TEST_PATH = '<解包目录>/extension/out/test'
node out-tools/scripts/run-host-tests.js all
$env:OJ_PACKAGED_DIST_PATH = '<解包目录>/extension/dist'
node --test out-tools/scripts/test-tooling.js
```

本机证据在 `$env:TEMP`：`oj-ts-migration-types.log`、`oj-ts-migration-core.log`、`oj-ts-migration-emacs.log`、`oj-ts-migration-tooling.log`、`oj-ts-migration-lint.log`、`oj-ts-migration-ert.log`、`oj-ts-migration-vsix.log`、`oj-ts-migration-package-evidence.json`、`oj-ts-migration-packed-tooling.log`、`oj-ts-migration-packed-host.log`。包内容证据 JSON 记录解包路径、大小、VSIX 哈希与全部 25 个 dist 文件哈希。

## 已知边界

构建保留 `bufferutil`、`utf-8-validate`、`proxy-agent` 缺失与 yargs 动态 require 警告。没有运行可选的真实浏览器 / 线上网络冒烟，没有验证真实平台登录或提交；本地与 fixture 测试不代表这些分支已验证。Lint 仍有协议字段与测试 API 名称等 warning。

本次没有安装到用户正常 VS Code 配置，没有 Marketplace 发布、Git commit 或 push。
