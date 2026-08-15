# dsh-vision-toolkit

面向**纯文本 DeepSeek Harness Agent** 的原生视觉工程能力：图片问答、OCR、定位、UI 还原、像素对比、托管产物和 Web 设置——并额外提供**粘贴收图桥**：把截图直接粘贴到 DSH 聊天输入框，自动保存为工作区临时图片，交给 Agent 用 `vision_glance` 读取。

> 本仓库是 [Anionex/dsh-vision-toolkit](https://github.com/Anionex/dsh-vision-toolkit)（v0.1.2）的独立 MIT 分支，内部打包了固定的上游快照 [Anionex/agent-vision-toolkit](https://github.com/Anionex/agent-vision-toolkit)。分支在保留上游署名与许可的前提下，加入了下方列出的增强功能。

- [English](README.md)

## 分支新增功能

1. **粘贴 / 拖拽收图**（在输入框 `Ctrl+V` 或把图片拖到输入区）
   - 浏览器端在原生附件流程之前拦截图片文件；
   - 校验图片并（需要时）统一转成 PNG，兼容 BMP 等浏览器可解码的截图格式；
   - 通过同源接口写入 `<工作区>/.dsh-vision-toolkit/inbox/`；
   - 输入框自动插入读取指令，Agent 读取后删除临时图；
   - 超过 24 小时的 inbox 文件会在下次上传时自动清理。
2. **OpenAI Responses 接口路由**
   - 只通过 `/responses` 提供图片输入的模型（例如 `gpt-5.6-luna`、`grok-4.5`）自动走 `{baseUrl}/responses`，其他模型继续走 `{baseUrl}/chat/completions`。
3. **固定 User-Agent**
   - 内置 `vision_client.py` 显式发送 `User-Agent`，避免被网关以默认 urllib 标识拒绝（HTTP 403）。
4. **DSH 预览版兼容**
   - Web 路由使用当前 DSH Web Profile 的 `webServer` 服务名注册。

其余架构与上游一致：10 个 `vision_*` 工具、基于 Skill 的渐进式暴露、DSH Credentials、托管 Python 运行时、Web Settings。

## 工具总览

| 工具 | 执行方式 | 用途 |
|---|---|---|
| `vision_glance` | 远程视觉 API | 描述、问答、OCR、多图比较 |
| `vision_ground` | 远程视觉 API | 定位一个目标并返回像素框 |
| `vision_detect` | 远程视觉 API | 枚举一类元素并返回像素框 |
| `vision_long_screenshot_ocr` | 本地切分 + 远程 OCR | 长截图分段 OCR，附审计产物 |
| `vision_crop` | 本地 | 按像素框裁剪为 PNG/JPEG 产物 |
| `vision_trace` | 本地 | 平面图恢复为 SVG |
| `vision_pixel_diff` | 本地 | 像素级差异测量 |
| `vision_extract_foreground` | 本地 | 提取图标/Logo 为透明 PNG |
| `vision_dominant_colors` | 本地 | 提取调色板或校验候选颜色 |
| `vision_html_screenshot` | 本地 | 本地 HTML 渲染为 PNG |

远程工具只会把选中的图片字节发送给你配置的视觉接口；本地工具不需要 API Key。

## 环境要求

- 带 Web 或 Headless Profile 的 DeepSeek Harness。本分支在 `0.1.0-rc.5` 预览版源码环境中实测通过。
- Node.js `^22.19.0 || >=24.0.0`（与 DSH 一致）。
- Python 3.11+；managed 模式会在首次启动时准备隔离环境。
- 一个 OpenAI 兼容的视觉接口：
  - 多数模型走 `/chat/completions`；
  - 上面列出的特定模型走 `/responses`。

## 安装

先使用本地目录安装，便于审查代码：

```sh
dsh plugin --profile web add /path/to/dsh-vision-toolkit
dsh plugin --profile headless add /path/to/dsh-vision-toolkit
```

然后重启 Web Profile，并在浏览器里 `Ctrl+F5` 强制刷新。

发布到 GitHub/npm 后，可以把本地路径替换为包名：

```sh
dsh plugin --profile web add dsh-vision-toolkit
```

## 配置

### 1. 保存视觉 API Key

插件读取名为 `VISION_API_KEY` 的 DSH Credential 引用（可修改）。把密钥存入 DSH Credentials，例如在 `$DSH_HOME/.credentials.yaml` 中增加：

```yaml
VISION_API_KEY: sk-你的密钥
```

仓库本身不包含、也不需要任何真实密钥。

### 2. 选择服务与模型

打开 DSH Web 的 **设置 → 视觉工具**：

| 字段 | 默认值 | 说明 |
|---|---|---|
| 服务地址 | `https://api.inferera.com/v1` | OpenAI 兼容地址，结尾斜杠会被去除 |
| 模型 | `gemini-3.6-flash` | 多模态模型 ID，不是展示名 |
| Credential 引用 | `VISION_API_KEY` | 密钥的名字，不是密钥本身 |
| 输出语言 | `zh` | `zh` 或 `en` |

兼容端点示例：

- 任意标准 OpenAI 兼容服务：`https://api.example.com/v1`
- 只在 `/responses` 提供视觉能力的模型：直接填模型 ID（如 `gpt-5.6-luna`），本分支会自动路由。

保存并应用后，点击 **测试连接**。该测试只请求 `GET /models`，不会上传图片。

## 使用

### 常规图片流程

1. 把图片放进会话工作区（或配置的 `allowedDirs` 目录）。
2. 在会话中输入 `/vision-tools` 加载技能，或让 Agent 加载 `vision-tools` 技能。
3. 用自然语言下达指令，例如：

   > 用 `vision_glance` 看 `screenshots/bug.png`，告诉我报错信息。
   > 把 `notes.png` OCR 出来。
   > 用 `vision_pixel_diff` 对比 `before.png` 和 `after.png`。

### 粘贴收图流程

1. 截图（Win 截图、QQ、微信等都可以）。
2. 点击 DSH 聊天输入框，按 `Ctrl+V`（或把图片拖到输入区）。
3. 客户端把图片存入 `.dsh-vision-toolkit/inbox/`，并在输入框自动插入读取指令。
4. 在插入文字后面补上你的问题，发送。

Agent 读取后会删除临时图；24 小时以上的文件也会自动清理。

## 安全与隐私

- API Key 只存在于 DSH Credentials；设置响应、日志、工具结果和产物元数据均不包含密钥值。
- 收图接口只接受同源 DSH Web 请求，校验图片魔数，只写入 `<工作区>/.dsh-vision-toolkit/inbox/`。
- 本地工具（裁剪、SVG、像素对比、前景提取、颜色、HTML 截图）不会上传图片内容。
- 远程工具只上传选中的图片字节到已配置接口。
- 不要提交 `.env`、`.credentials.yaml`、会话日志或个人截图；本仓库不包含任何这些文件。

安全报告方式见 [SECURITY.md](SECURITY.md)。

## 目录结构

```
src/                  DSH 宿主插件与 Web 后端（TypeScript）
src/client/           浏览器端：工具卡片、设置页、粘贴收图桥
vendor/               固定上游快照与完整性清单
runtime/              managed Python 依赖与启动资源
lib/                  随包发布的编译产物
scripts/              构建、上游清单与可移植性校验脚本
examples/             UI 还原参考示例
tests/                宿主端与客户端测试
docs/                 随包携带的上游文档
```

## 构建

把本仓库放在 DeepSeek Harness 源码树旁（与 `vendor/`、`packages/` 平级）：

```sh
pnpm install
pnpm run build
pnpm run verify:portable
```

仓库已提交 `lib/` 编译产物，不构建也可以直接安装使用。

## 发布到 npm 之前

1. 仓库元数据当前指向 `https://github.com/xingluo-wink/vision-toolkit-fork`，
   仓库地址变化时请同步更新。
2. 保留上游署名：`LICENSE`、`vendor/agent-vision-toolkit/LICENSE` 和
   `dsh.visionToolkit` 元数据必须保留。
3. 修改元数据后重新执行 `pnpm run verify:portable`。
4. 如需调整粘贴桥的中文提示，检查 `src/client/index.tsx` 与 `src/web.ts`。
5. 发布时按需移除或改写本分支说明段落。

## 署名与许可

- 上游 DSH 集成：[Anionex/dsh-vision-toolkit](https://github.com/Anionex/dsh-vision-toolkit)（MIT）
- 上游视觉工具箱：[Anionex/agent-vision-toolkit](https://github.com/Anionex/agent-vision-toolkit)（MIT）
- 本分支：MIT License，见 [LICENSE](LICENSE)。
