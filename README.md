# Archisles · 个人行动工作台

![Archisles · 一个人，也可以拥有许多世界。](https://raw.githubusercontent.com/jerry-166/action-workbench-releases/main/media/archisles-banner.png)

准备秋招，找实习。用 Archisles 从邮件里提取笔试和面试安排，按公司找资料，跟进每一次投递。

Archisles 是「行动工作台」的新名称。已发布的 v0.3.3-rc.3 仍使用原来的名称和图标，提供 ZIP 解压版。安装包尚未发布。

## Windows x64 预发布版

在 [v0.3.3-rc.3](https://github.com/jerry-166/action-workbench-releases/releases/tag/v0.3.3-rc.3) 的附件区下载 `ActionWorkbench-windows-x64-0.3.3-rc.3.zip` 和同名 `.sha256` 文件。GitHub 自动生成的 Source code 压缩包供开发者使用。

1. 已有用户请先备份工作台数据。新旧版本可能共用同一个数据目录。
2. 在下载目录里运行以下 PowerShell 命令，核对下载内容。程序未做 Windows 代码签名。摘要只能校验文件内容，不能证明发行方身份。
3. 确认摘要一致后完整解压 ZIP，运行目录中的 `ActionWorkbench.exe`，并保留同目录的运行文件。

```powershell
$file = 'ActionWorkbench-windows-x64-0.3.3-rc.3.zip'
$expected = ((Get-Content -LiteralPath "$file.sha256" -Raw) -split '\s+')[0]
if ((Get-FileHash -LiteralPath $file -Algorithm SHA256).Hash -ne $expected) { throw '摘要不符，请勿运行' }
```

此版本不开放在线插件商店。原有用户目录中的旧插件将被隔离，数据默认保留。配置邮箱前请先核对服务商和同步范围。

## 从源码运行

当前源码为 0.3.3-rc.14。公开版支持通过 MCP 连接微信群招聘来源，也可以导入 JSON。公开版不含微信数据库直连模块。上方下载链接仍对应已发布的旧版。

在 Windows x64 上使用 Node.js 22.22.1 或兼容版本，在本目录运行以下命令。

```powershell
npm ci --ignore-scripts  # 按锁文件安装，构建脚本将校验并解压 Electron
npm test               # 运行插件相关隔离测试
npm run package        # 在 dist 下生成 Windows 压缩包
node scripts/verify-distribution.mjs  # 核验运行文件和公钥配置
npm run installer       # 按已校验的 ZIP 生成当前用户安装包，需要 7z.exe
npm run installer -- --check  # 在独立目录验收安装、覆盖与卸载
npm run test:p1        # 使用临时数据检查插件页面及后台
npm run test:effect    # 验证本地效果子窗口及回收
```

当前源码以未配置商店的模式构建，无需任何签名私钥。

本仓库不分发个人工作台数据库、邮箱配置或用户插件目录。请勿提交本机数据、密钥、含个人信息的截图或日志。
