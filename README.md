# Aftertalk · 许飞数字人后采

当前版本为 `spatius demo v0.1.0`。

文档版本：`readme 2.0`。

Aftertalk 是一个中文语音交互演示。场景设在《后会友期》录制最后一天，最终选择和告别已经结束。你以临时 PD 的身份用普通话提问，许飞数字人会结合节目资料回答。对话由模型模拟生成，角色的记忆范围截至录制当天。

## 可以体验什么

- 点击一次即可**连续后采**。说完问题后，页面会收尾识别并提交问题。数字人答完后自动恢复聆听，可以接着追问。
- 播放期间可以**插话打断**。识别到至少 7 个汉字、字母或数字时，数字人会停止当前回答并说「嗯，你说」，随后把插话作为下一轮问题。
- CosyVoice 使用配置的自定义音色生成语音，Spatius AvatarKit 让**语音与口型同步**。页面同步显示字幕，支持静音和横竖屏布局。
- 数字人**基于节目资料回答**。后端核对本地原文，按录制时点和角色视角筛选依据。提示词要求以第一人称用中文口语作答，每轮最多 6 句。

## 本地运行

需要 Node.js 22.12+、Python 3.11+ 和支持中文 Web Speech API 的浏览器，建议使用桌面版 Chrome。以下终端命令适用于 macOS / Linux，暂未提供 Windows 原生终端的启动步骤。语音体验依赖麦克风权限、网络连接及以下服务凭据。

### 0. 下载项目

使用 Git 在终端克隆仓库，并进入项目目录：

```bash
git clone https://github.com/joyeuxgentil0921-alt/spatius-demo.git
cd spatius-demo
```

也可在仓库页面选择「Code → Download ZIP」，解压后在终端进入包含 `README.md`、`web/` 和 `server/` 的项目根目录。以下安装和启动命令均在该目录的终端中执行。

### 1. 安装依赖

在项目根目录运行以下命令安装依赖。

```bash
npm --prefix web ci
python3 -m venv server/.venv
server/.venv/bin/python -m pip install -r server/requirements.lock.txt
test -f server/.env || cp server/.env.example server/.env
```

### 2. 配置服务

每位使用者需要自行准备 Spatius、智谱开放平台和阿里云百炼的服务凭据，以及可用的数字人 ID 和 CosyVoice 音色 ID。仓库不提供共享 API Key；下载源码后，需完成下表中的配置才能进行对话。

编辑 `server/.env`。可从配置模板查看默认值。[server/.env.example](server/.env.example)

| 服务 | 需要填写 | 配置说明 |
| --- | --- | --- |
| Spatius | `SPATIUS_APP_ID`、`SPATIUS_API_KEY`、`SPATIUS_AVATAR_ID` | Avatar ID 填 Prism 数字人的 UUID。`SPATIUS_REGION` 默认 `cn-beijing`，也支持 `us-west` 和 `ap-northeast`，需与应用区域一致。 |
| 智谱开放平台 | `ZHIPU_API_KEY` | `LLM_MODEL` 默认 `glm-4-flash-250414`。 |
| 阿里云百炼 CosyVoice | `DASHSCOPE_API_KEY`、`COSYVOICE_VOICE_ID` | `COSYVOICE_MODEL` 默认 `cosyvoice-v3.5-flash`，需与音色绑定的模型一致。`COSYVOICE_REGION` 默认 `cn-beijing`，也支持 `ap-southeast-1`。`COSYVOICE_WORKSPACE_ID` 用于业务空间专属域名，可留空。 |


### 3. 开始后采

```bash
bash scripts/dev.sh
```

脚本同时启动 Vite（端口 `5173`）和 FastAPI（端口 `8000`）。前端通过 Vite 代理访问 `/api`。打开页面后，等待数字人首帧出现。[打开 Aftertalk](http://localhost:5173)

1. 点击「开始后采」，允许浏览器访问麦克风。
2. 用普通话提问，例如「你怎么理解这次告别？」。回答结束后，可以接着问「那过去那些好的日子还算数吗？」。
3. 点击「许飞」静音或恢复声音。点击「结束后采」关闭会话并释放麦克风。再次开始会开启新的采访。

## 技术实现

```mermaid
flowchart TD
    A["麦克风 → 浏览器中文语音识别"] --> B["FastAPI → 智谱 GLM 生成回复"]
    B --> C["百炼 CosyVoice → 16 kHz 单声道 PCM16"]
    C --> D["Spatius AvatarKit Direct Mode → 语音和口型"]
```

前端使用 React、TypeScript 和 Vite。Web Audio 检测静音，Web Speech API 执行中文转写。较长的流式回复可以先合成开头并播放，同时继续生成后续内容。后端通过 `sessionId` 区分采访上下文，通过 `requestId` 对同一轮请求去重。会话暂存在内存中，重启服务后清除。

| API | 用途 |
| --- | --- |
| `GET /api/health` | 检查后端是否启动 |
| `GET /api/config` | 获取前端初始化需要的应用 ID、数字人 ID 和区域 |
| `POST /api/session-token` | 申请有效期为 15 分钟的 Spatius 会话凭证 |
| `POST /api/chat` | 生成带上下文的回复，支持 JSON 和 NDJSON 流式响应 |
| `POST /api/tts` | 返回 CosyVoice 合成的原始 PCM16 字节 |

FastAPI 提供可交互的接口文档。[Swagger UI](http://127.0.0.1:8000/api/docs)

## 项目结构

| 路径 | 内容 |
| --- | --- |
| [`web/`](web/) | 采访界面、语音识别、数字人会话及前端测试 |
| [`server/`](server/) | FastAPI 接口、智谱对话、CosyVoice 合成及后端测试 |
| [`knowledge/xufei/`](knowledge/xufei/) | 运行提示词、回答依据卡和节目资料核对 |
| [`许飞人设分析/`](许飞人设分析/) | 人设研究与后端引用的节目原稿 |
| [`背景图设置/`](背景图设置/) | 背景原图及横屏、竖屏设计参考 |
| [`scripts/dev.sh`](scripts/dev.sh) | 本地联合启动脚本 |

后端会校验依据卡中的摘录能在原文中找到。发布仓库时请确认以下两个来源文件随代码提交。如果 `许飞人设分析/` 在本地带有独立的 `.git` 目录，提交时需确认仓库里能直接访问节目原稿。

- [许飞节目原话](许飞人设分析/许飞节目原话.txt)
- [节目补充核对](knowledge/xufei/research/节目补充核对.md)

## 测试与构建

在项目根目录运行以下测试和构建命令。

```bash
npm --prefix web test
(cd server && .venv/bin/python -m unittest discover -v)
npm --prefix web run build
```

浏览器集成测试使用本机 Chrome。启动前后端并配置服务凭据后，运行 `npm --prefix web run test:live`。部分用例使用受控语音输入，覆盖连接清理、连续对话、播放和静音。可运行 `(cd server && .venv/bin/python check_cosyvoice.py)` 单独检查音色，合成成功时会生成本地试听 WAV。

前端构建产物位于 `web/dist/`。部署时需将同源的 `/api` 转发到 FastAPI，并以 `application/wasm` 提供 AvatarKit 的 WASM 文件。

## 延伸资料

- [后采资料与人设](knowledge/xufei/后采资料与人设.md)
- [Spatius 作业执行工作流](Spatius作业执行工作流.md)
- [开发与验收记录](development-log.md)
