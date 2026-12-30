> 当前语音合成：百炼华北2（北京）CosyVoice，模型 cosyvoice-v3.5-flash，使用 server/.env 的 COSYVOICE_VOICE_ID；旧步骤中的 edge-tts 方案保留作历史参考。当前配置与检查以 README 为准。

> 许飞后采每次回答最多 6 句。结合现有资料、性格表达参考和上下文，直接回答核心问题。

**Spatius 作业执行工作流**

本项目采用《后会友期》节目录制最后一天的后采场景。最终选择和告别已经完成，临时 PD 对许飞数字人提问，数字人根据节目原话与可确认互动自然回答。

当前角色、回答依据与输出规则以 [第一步项目记录](development-log.md)、[后采资料与人设](knowledge/xufei/后采资料与人设.md) 和 [新提示词](knowledge/xufei/system_prompt.md) 为准。以下第 2 步及以后保留原技术路线，其中 Alex、weekend plans、英语字数、英语语音识别与英语音色属于旧方案示例，后续实现时须按本场景替换；第 8 步应读取本次新提示词；旧人物设定与英语示例均不作为当前运行依据。中文语音识别语言采用 `zh-CN`，音色在语音接入步骤中选用中文音色。

开发时间按 240 分钟分配。交付时间按收到题目后的第 2 天安排。README 填写执行时记录的耗时。

运行链路为：麦克风 → Web Speech API → 用户文本 → FastAPI → 智谱 GLM → 回复文本 → edge-tts → MP3 → FFmpeg → PCM → 浏览器 AvatarKit → 数字人发声。

**第 1 步：整理后采资料并确定对话任务。计划用时 10 分钟，已完成。**

打开本地“许飞”资料，核对节目原话整理稿、采访文本、长访谈转写、人设分析与原有提示词。整理《后会友期》录制最后一天可知的关系选择、情感变化、嘉宾互动与告别，为每条回答依据保留来源位置与使用限制。

将数字人设为许飞，将用户设为临时 PD。只输出中文口语，按问题自然展开；不能使用录制后信息、来源冲突台词或未核准的心理设定。演示目标为连续完成 4 轮后采，不固定反问。身份说明采用依据公开资料塑造的数字人演示，不声称真人参与或官方授权。

在 `development-log.md` 记录场景、资料核对范围、输出约束与验收情况。将本次补核的网页与本地材料区分，将二次分析和拟写示例与节目原话区分。回答长度以当前运行提示词的 6 句上限为准。后续每次修改追加开发记录，实际耗时按真实计时填写。

本步产出：`development-log.md`、`knowledge/xufei/后采资料与人设.md`、`knowledge/xufei/answer_basis.json`、`knowledge/xufei/system_prompt.md`、`knowledge/xufei/interview_cases.json`。静态检查覆盖来源位置、说话人归属限制、场景过滤与试问映射；模型实跑、语音和数字人链路验收安排在后续步骤。

**第 2 步：安装开发工具。用时 15 分钟，累计 25 分钟。**

安装 [Trae](https://www.trae.ai/)。登录后选择 Free，在 Auto 模式中使用账户额度。账户额度归零后，在编辑器中继续编写代码。套餐信息参考 [Trae 套餐页](https://www.trae.ai/pricing)。

安装 Node.js 22.12 或后续 LTS 版本，用于运行 Vite。安装 Python 3.11，用于运行后端。安装 Git，用于记录代码版本。安装 FFmpeg，用于转换音频。安装 Edge，用于测试浏览器语音识别。安装 OBS Studio，用于录屏。

在终端先执行 `node --version`。随后执行 `python3 --version`。接着执行 `git --version`。最后执行 `ffmpeg -version`，将输出写入开发记录。

本步产出：开发记录中的工具版本。

**第 3 步：申请 Spatius 接入凭据。用时 15 分钟，累计 40 分钟。**

进入 [Spatius Studio](https://app.spatius.ai/)，注册账号。进入 [Apps](https://app.spatius.ai/apps)，创建应用。复制 App ID。在应用的 Developer → API Key 中生成 API Key。[凭据说明](https://docs.spatius.ai/api-reference/auth)

进入 [数字人库](https://app.spatius.ai/avatars/library)，选择标记为 Prism 的数字人。复制该数字人的 Avatar ID。此处使用的 ID 为 UUID。

本流程采用 Direct Mode。该路线使用 Prism，Web SDK 安装 `@spatius/avatarkit@1`。[路线说明](https://docs.spatius.ai/llms.txt)

查看账户积分。当前文档写明每月发放 1,000 积分，实时 Avatar 按每分钟 10 积分使用。截图留存账户显示的额度。每次测试结束后关闭数字人连接。[额度说明](https://docs.spatius.ai/getting-started)

本步产出：供后端读取的 Spatius 凭据。

**第 4 步：申请智谱模型 API。用时 10 分钟，累计 50 分钟。**

进入 [智谱开放平台](https://open.bigmodel.cn/)，完成注册。进入 [API Keys](https://bigmodel.cn/usercenter/proj-mgmt/apikeys)，选择“模型标准 API”类型，创建 Key。[接入说明](https://docs.bigmodel.cn/cn/guide/start/quick-start)

本流程选择 `glm-4-flash-250414`。文档将该模型列为 0 元 API。执行时在控制台核对模型价格，价格显示 0 元后进入调用测试。[模型说明](https://docs.bigmodel.cn/cn/guide/models/free/glm-4-flash-250414)

后端调用地址为 `POST https://open.bigmodel.cn/api/paas/v4/chat/completions`。请求头使用 `Authorization: Bearer <ZHIPU_API_KEY>`。请求体的 `model` 填入 `glm-4-flash-250414`。[HTTP 接口示例](https://docs.bigmodel.cn/cn/guide/start/quick-start)

本步产出：供后端读取的 `ZHIPU_API_KEY`。

**第 5 步：建立项目。用时 20 分钟，累计 70 分钟。**

创建目录 `spatius-voice-demo`。进入目录，执行 `git init`。

执行 `npm create vite@latest web -- --template react-ts`。进入 `web`，执行 `npm install`，随后执行 `npm install @spatius/avatarkit@1`。

返回项目根目录，创建 `server`。进入该目录，执行 `python3 -m venv .venv`。执行 `source .venv/bin/activate`。执行 `pip install fastapi uvicorn httpx python-dotenv edge-tts`。

在 `server/.env` 中按下列名称填写配置：

```dotenv
SPATIUS_APP_ID=填写应用ID
SPATIUS_API_KEY=填写Spatius密钥
SPATIUS_AVATAR_ID=填写Prism数字人UUID
SPATIUS_REGION=cn-beijing
ZHIPU_API_KEY=填写智谱密钥
LLM_MODEL=glm-4-flash-250414
TTS_VOICE=en-GB-SoniaNeural
PCM_SAMPLE_RATE=16000
```

让后端通过 `python-dotenv` 读取该文件。在根目录的 `.gitignore` 中加入以下路径：

```gitignore
.env
.env.*
!.env.example
.venv/
node_modules/
__pycache__/
tmp/
```

创建 `server/.env.example`。其中的密钥值使用 `YOUR_API_KEY` 占位符。

把下面的 prompt 发给 Trae，生成项目骨架：

```text
请在当前项目中实现英语口语陪练 Web Demo。
先建立 React + Vite 前端。
随后建立 FastAPI 后端，监听 127.0.0.1:8000。
让 Vite 将 /api 请求代理到该后端。
先实现 GET /api/config。返回体先写 appId 字段，随后写 avatarId 字段，最后写 region 字段。
再实现 POST /api/session-token，由后端申请 Spatius Session Token。
然后实现 POST /api/chat。收到 text 后，按 sessionId 读取历史，通过 requestId 去重，随后返回 reply。
最后实现 POST /api/tts，接收 reply，返回 application/octet-stream 类型的 PCM 字节。
所有 API Key 从 server/.env 读取。
每完成一个接口，给出调用命令，再说明对应文件的职责。
```

上述 `/api/` 路径属于本项目设计。Spatius 的服务接口在下一步接入。

本步产出：能够启动的项目骨架。

**第 6 步：让数字人出现在页面中。用时 30 分钟，累计 100 分钟。**

打开 [Spatius 示例仓库](https://github.com/spatius-ai/spatius-integration-demo/tree/main/direct-mode/clients/web/reference/react)，参考其中的渲染代码，将 AvatarView 接入本项目。对话接口按第 5 步的设计实现。[示例路线说明](https://github.com/spatius-ai/spatius-integration-demo/tree/main/direct-mode)

在 `vite.config.ts` 中启用 `avatarkitVitePlugin()`。在 Edge 的 Network 面板查看 `.wasm` 请求，验收值为 HTTP 200，响应类型为 `application/wasm`。[构建说明](https://docs.spatius.ai/sdk-reference/web-sdk/toolchain)

实现 `POST /api/session-token`。后端向 `https://console.cn-beijing.spatialwalk.top/v1/console/session-tokens` 发送 POST。请求头填写 `X-API-Key`。请求体的 `expireAt` 填写当前 Unix 秒数加 900。后端将响应中的 `sessionToken` 返回给前端。[Token 接口说明](https://docs.spatius.ai/api-reference/api-reference)

前端读取 `/api/config`。使用 App ID 初始化 SDK，将 `region` 设为 `cn-beijing`，将驱动模式设为 `DrivingServiceMode.direct`。调用 `AvatarSDK.setSessionToken()`，随后按 Avatar ID 加载资源，创建 AvatarView。

在视图的 `audioFormat` 中将 `sampleRate` 设为 16000，`channelCount` 设为 1，`inputAudioFormat` 设为 `pcm`。监听 `onFirstRendering`，首帧出现后启用“开始练习”按钮。

在按钮点击处理函数内调用 `controller.initializeAudioContext()`，等待完成后调用 `controller.start()`。[SDK 接入说明](https://docs.spatius.ai/sdk-reference/web-sdk/reference)

后端执行 `uvicorn app:app --host 127.0.0.1 --port 8000`。前端执行 `npm run dev -- --host 127.0.0.1`。通过 `http://localhost:5173` 打开页面。

本步验收：页面出现数字人，连接状态进入 `connected`。

**第 7 步：把麦克风语音转成文字。用时 20 分钟，累计 120 分钟。**

使用 Web Speech API 的 `SpeechRecognition` 接口。读取 `window.SpeechRecognition`，浏览器使用前缀接口时读取 `window.webkitSpeechRecognition`。将语言设为 `en-US`。将 `continuous` 设为 `false`，将 `interimResults` 设为 `false`。

用户点击“开始说话”后调用 `recognition.start()`。浏览器弹出权限请求时，允许访问麦克风。`result` 事件返回文本后，把转写显示在页面中，随后发送给 `/api/chat`。每次 `requestId` 处理一条转写。

本环节通过浏览器授权接入。接口说明见 [SpeechRecognition 文档](https://developer.mozilla.org/en-US/docs/Web/API/SpeechRecognition)。浏览器支持情况以说出一句话后得到的转写验收。

先说出 “I want to practice talking about my weekend.”。查看页面是否出现对应文本。识别返回错误时，先记录 `error` 事件代码，再核对系统麦克风权限，随后核对网页权限，最后在 Chrome 中重复同一句测试。以产生转写的浏览器作为录屏环境。

转写返回后结束本轮采集。数字人播放结束后，用户点击“开始说话”进入下一轮。

本步产出：来自麦克风的用户文本。

**第 8 步：让模型根据上下文回复。用时 20 分钟，累计 140 分钟。**

在后端按 `sessionId` 保存对话。每轮先读取 system prompt，再读取历史消息，随后追加用户本轮文本。调用智谱 API 后读取 `choices[0].message.content`，将其作为 `reply` 保存，随后返回前端。

将以下 prompt 写入 system 消息：

```text
你叫 Alex，担任英语口语陪练。
本次话题是 weekend plans。
根据对话历史理解用户本轮表达。
先回应用户提到的一件事。
用户表达中出现语法问题时，随后给出一句改写示范。
最后围绕用户刚提到的内容提出一个问题。
每轮输出 20 至 40 个英文单词。
输出内容为供 TTS 朗读的英语文本。
纠错依据来自 ASR 转写的文字。
用户转向其他话题时，用一个问题引导用户继续介绍周末安排。
```

先在接口测试中发送第一轮文本 “I plan to visit a museum.”。收到回复后发送第二轮文本 “I will go there with my sister.”。查看模型下一轮提问是否承接 museum 或 sister。

在 `development-log.md` 保存本次 prompt。记录模型第一次返回的原文。对照验收标准写出差异。修改 prompt 后再次发送同一段用户输入，保存第二次结果。

本步产出：根据对话历史生成的 `reply`。

**第 9 步：把回复转成音频。用时 20 分钟，累计 160 分钟。**

在后端用 edge-tts 合成 `reply`。接入方式为 Python 包调用。先执行 `edge-tts --list-voices`，确认 `en-GB-SoniaNeural` 出现在结果中。通过 `await edge_tts.Communicate(reply, "en-GB-SoniaNeural").save(mp3_path)` 保存 MP3。[edge-tts 项目说明](https://github.com/rany2/edge-tts)

使用 FFmpeg 转换 MP3。先将输出编码设为 16-bit signed little-endian PCM，再将通道数设为 1，最后将采样率设为 16000。执行命令：

```bash
ffmpeg -y -i reply.mp3 -ac 1 -ar 16000 -c:a pcm_s16le -f s16le reply.pcm
```

上述参数将输出编码设为 `pcm_s16le`，随后以 `s16le` 格式写出字节。[FFmpeg 参数说明](https://ffmpeg.org/ffmpeg.html)

每次请求使用单独的临时目录保存音频。转换完成后，由 `/api/tts` 返回 PCM 字节。请求结束后清理临时目录。

先合成一句 “What will you do this weekend?”，用 `ffplay -f s16le -ar 16000 -ac 1 reply.pcm` 播放检查。验收标准为听到这句英语。

本步产出：供 AvatarKit 读取的 PCM 字节。

**第 10 步：用回复音频驱动数字人。用时 25 分钟，累计 185 分钟。**

前端拿到 `/api/chat` 返回的 `reply` 后，将其发送到 `/api/tts`。读取 TTS 响应的 `ArrayBuffer`，调用 `controller.send(pcmArrayBuffer, true)`。这里的 `true` 标记本轮音频输入结束。[发送接口说明](https://docs.spatius.ai/sdk-reference/web-sdk/reference)

AvatarKit 将回复音频送入 Motion Server。Motion Server 返回动作数据后，AvatarKit 按音频播放进度渲染数字人。[音频链路说明](https://docs.spatius.ai/concepts/audio)

由 AvatarKit 负责本轮播放。收到 `playing` 后，页面显示“Alex 正在回答”。收到播放后的 `idle` 后，页面启用“开始说话”。

若数字人播放出现问题，把下面的 prompt 发给 Trae：

```text
请沿 reply 文本 → edge-tts MP3 → FFmpeg PCM → AvatarKit 的顺序定位问题。
先核对本轮 reply。
再记录 MP3 文件大小。
随后核对 FFmpeg 输出参数。
然后核对 PCM 字节长度是否为 2 的倍数。
再核对 AvatarView 的 sampleRate 是否为 16000。
随后记录 controller.send 的调用次数。
最后检查 onConversationState 的状态变化。
每次修改一处后重跑同一句文本，记录观察结果。
验收标准为听到回复，随后观察到数字人口型随语音变化。
```

每次使用该 prompt 后，将第一次诊断结果写入开发记录。随后写出实际修改。最后记录重测结果。

本步验收：麦克风输入经过链路后，数字人开口回答。

**第 11 步：验收 4 轮语音对话。用时 15 分钟，累计 200 分钟。**

开始第 1 轮，介绍周末想去的地点。等待数字人回答。

进入第 2 轮，说明同行的人。等待数字人回答。

进入第 3 轮，说明出发时间。等待数字人回答。

进入第 4 轮，回答数字人上一轮提出的问题。等待数字人回答。

逐轮检查转写是否来自本轮语音。随后检查回复是否承接上一轮内容。再听取数字人发声。最后查看发声期间的口型变化。

点击“结束练习”后调用 `controller.close()`，随后释放视图资源。在账户中记录本次使用的积分。

本步产出：开发记录中的 4 轮验收结果。

**第 12 步：记录响应延迟。用时 10 分钟，累计 210 分钟。**

本流程选择“降低延迟”作为加分项。

在浏览器的 `speechend` 事件中用 `performance.now()` 记录 `t0`。将其注明为浏览器语音结束事件时间。

通过 OBS 录制对话。回看录屏，以用户话音结束为起点，以数字人首个发声为终点，测量题目要求的响应延迟。SDK 的 `playing` 事件用于辅助定位播放阶段。[状态事件说明](https://docs.spatius.ai/sdk-reference/web-sdk/reference)

在后端记录 LLM 请求耗时。随后记录 TTS 合成耗时。再记录 FFmpeg 转换耗时。把各段结果写入 `latency.md`。

先测 3 轮。随后将回复上限从 40 个英文单词调整为 25 个英文单词。再测 3 轮，记录修改前后的延迟。用测量结果说明变化。

本步产出：`latency.md` 中的测量记录。

**第 13 步：编写 README。用时 15 分钟，累计 225 分钟。**

先写场景说明，解释用户如何开始一次练习。

随后按麦克风到数字人的顺序说明每段链路，注明对应代码文件。

接着写启动步骤，从填写 `.env` 开始，写到浏览器打开页面为止。

然后写服务接入情况，逐步说明每个凭据的申请入口。API Key 的值使用占位符。

继续记录 AI 编程工具的使用情况。将第 5 步的开发 prompt 作为第 1 条。将第 8 步的 system prompt 作为第 2 条。将第 10 步的排查 prompt 作为第 3 条。每条后面先贴首次输出，再说明验收差异，随后说明修改，最后记录重测结果。

接着从开发记录中选取阻塞时间最长的问题，写出出现问题的操作，再写定位过程，随后写代码修改，最后写验证结果。

随后填写开始时间，再填写结束时间，计算投入时长。最后附上 `latency.md` 的测量结果。

本步产出：仓库根目录的 `README.md`。

**第 14 步：录制 2—3 分钟演示。用时 10 分钟，累计 235 分钟。**

打开 OBS。在 macOS 13 或后续版本中，通过 macOS Screen Capture 来源捕获浏览器画面。启用该来源的系统音频。随后添加麦克风输入。OBS 的版本要求参考 [OBS 音频采集说明](https://obsproject.com/kb/macos-desktop-audio-capture-guide)。

戴上耳机，先录制 10 秒。回放时先确认自己的声音，再确认数字人的声音。随后开始演示录制。

前 20 秒介绍英语口语陪练场景。接下来的约 100 秒演示 4 轮对话。随后用约 20 秒展示延迟记录。最后用约 20 秒说明启动入口。

将录屏导出为 MP4，命名为 `demo.mp4`。回看一遍，确认语音对话达到 4 轮。

本步产出：带声音的 `demo.mp4`。

**第 15 步：提交作业。用时 5 分钟，累计 240 分钟。**

执行 `git check-ignore server/.env`，确认命令返回该文件路径。随后执行 `git status --short`，逐个检查待提交文件。再检查代码中的密钥字段，确认值来自环境变量或占位符。

将源码提交到 Git。随后在 GitHub 创建仓库，推送代码。在 README 中填入录屏的访问链接。后端运行地址保留为 `127.0.0.1`，通过录屏展示运行结果。

最后提交 `demo.mp4` 的访问链接。随后提交 GitHub 仓库链接。README 随仓库提交。

本步产出：用于作业提交的访问链接。
