# OJ Assistant 重构验证（2026-12-02）

## 交付物

- `oj-assistant-plus-refactor-20261202.vsix`：81 个文件，约 1.32 MB。
- SHA-256：`F960D3985DC402AB1223A078593F25C5780DEE94956E4A38E2D7DADACE057548`。
- 包内 15 个 `dist` 文件（含延迟加载分块及许可证）与生产构建逐文件 SHA-256 一致。
- 没有发布 Marketplace、安装到用户配置或提交 / 推送 Git。

## 验证结果

| 验证 | 结果 |
| --- | --- |
| `npm run test:core` | 114 passing，包括 22 项新增重构回归；七种语言真实编译 / 运行均通过 |
| `node --test emacs/test/bridge.test.cjs` | 12 passed，0 skipped |
| 生产构建与 VSIX 打包 | 成功；有 4 项 Puppeteer 依赖打包警告，见限制 |
| 活跃 LSP 批次 | 14 个源码 / 构建 / 测试文件，0 error；最终测试与运行脚本再次检查 |
| 解包 VSIX · 链接模式宿主 | `PRACTICE_HOST_PASS`，exit 0 |
| 解包 VSIX · 账号模式宿主 | `SUBMISSION_RESTRICTIONS_HOST_PASS`、`SAVED_ACCOUNT_HOST_PASS`、`NESTED_FOLDER_HOST_PASS`、`ACCOUNT_HOST_PASS`，exit 0 |

宿主验证使用本机 VS Code，独立临时用户配置和测试凭据。链接模式覆盖 C++ / Python 运行、语言切换、代码保留、16 次并发切题、过期页面操作与测试保存。账号模式覆盖多账号 / 嵌套目录隔离、SecretStorage 迁移、默认语言匹配、样例与自定义测试、题面身份、AC 状态、取消后仅查询恢复、冷却防重交及账号库操作。

解包验证仅向临时扩展目录加入编译后的测试 harness（`out`），没有改变 `dist` 或 manifest，也没有借用源码仓库的 `node_modules`。测试代码必须位于被测扩展目录内，以共用 VS Code 的扩展专属 API 实例；从外部源码目录启动时，webview 拦截断言并不适用于另一扩展目录。

## 启动测量

同一脚本使用 7 个独立 Node v24.18.0 子进程，统计冷模块加载中位数：

| 对象 | 加载时间 | RSS 增量 |
| --- | --- | --- |
| 前一轮保存的未重构 `out/extension.js` 基线 | 442.76 ms | 35,708,928 bytes |
| 本轮重构 `out/extension.js` | 122.40 ms | 7,749,632 bytes |
| 本轮生产 `dist/extension.js` | 40.69 ms | 6,352,896 bytes |

重构后的源码入口在激活前注册命令数为 0，未加载浏览器模块或平台实现。生产 bundle 的 Node module cache 数量不能用于统计 bundle 内部模块。

这些数字只测 **Node 冷模块加载**，不是实际 VS Code 激活、绘制、输入延迟或长期内存。基线来自前一轮保存的测量，不是本轮重新构建的配对基线。

## 可复现命令

以下入口已随后续 TypeScript 迁移更新；本页保留的 VSIX 哈希和测量属于原重构包，迁移结果另见 [TypeScript 验证记录](typescript-verification-20261202.md)。

```powershell
npm run test:core
npm run test:emacs
$env:OJ_VSCODE_PATH = 'D:/Microsoft VS Code/Code.exe'
npm run test:host
node out-tools/scripts/benchmark-startup.js dist/extension.js
```

解包版本的宿主验证：将编译后的 `out` 放到解包的 `extension` 下，然后设置以下变量。**这些目录仅供测试，不能用于用户正常安装。**

```powershell
$env:OJ_EXTENSION_PATH = '<解包目录>/extension'
$env:OJ_HOST_TEST_PATH = '<解包目录>/extension/out/test'
node out-tools/scripts/run-host-tests.js all
```

本机证据日志位于 `$env:TEMP`：

- `oj-refactor-core-final.log`
- `oj-refactor-vsix.log`
- `oj-refactor-packed-host-verified.log`
- 前一轮基线 `oj-assistant-refactor-baseline.json`

## 限制

- 没有使用真实账号进行浏览器登录、线上上传或真实平台回归；宿主中的上传 / 评测使用 fixture 后端。
- 构建有 `bufferutil`、`utf-8-validate`、`proxy-agent` 缺失及 yargs 动态 require 警告，来自 Puppeteer 浏览器依赖。核心与宿主测试成功不等于浏览器登录分支已实测。
- ESLint 无 error，仍有现有平台协议字段及测试 mock API 名称等 warning。
- 本轮修复生产构建 `esnext` 默认采用 classic 模块解析的问题，显式使用 Node 模块解析；并修复关闭最后一个编辑器后运行 / 提交 enablement 未清除。
