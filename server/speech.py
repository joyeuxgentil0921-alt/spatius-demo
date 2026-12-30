"""CosyVoice custom-voice synthesis, returning mono PCM16 for AvatarKit."""

import asyncio
import json
import re
import shutil
import ssl
import time
from dataclasses import dataclass, field
from pathlib import Path
from uuid import uuid4

import aiohttp
import certifi
import imageio_ffmpeg
from fastapi import HTTPException

from conversation import configuration

PCM_SAMPLE_RATE = 16000
DEFAULT_MODEL = 'cosyvoice-v3.5-flash'
REGIONAL_HOSTS = {
    'cn-beijing': 'dashscope.aliyuncs.com',
    'ap-southeast-1': 'dashscope-intl.aliyuncs.com',
}
MAX_AUDIO_BYTES = 32 * 1024 * 1024


@dataclass(frozen=True)
class CosyVoiceSettings:
    api_key: str = field(repr=False)
    voice_id: str
    model: str
    region: str
    host: str

    @property
    def websocket_url(self) -> str:
        return f'wss://{self.host}/api-ws/v1/inference'

    @property
    def customization_url(self) -> str:
        return f'https://{self.host}/api/v1/services/audio/tts/customization'


def cosyvoice_settings() -> CosyVoiceSettings:
    values = configuration()
    missing = [name for name in ('DASHSCOPE_API_KEY', 'COSYVOICE_VOICE_ID') if not (values.get(name) or '').strip()]
    if missing:
        raise HTTPException(503, f'请先在 server/.env 填写：{"、".join(missing)}。')
    api_key = values['DASHSCOPE_API_KEY'].strip()
    if not api_key.isascii() or any(character.isspace() or ord(character) < 33 for character in api_key):
        raise HTTPException(503, 'DASHSCOPE_API_KEY 格式无效，请只填写百炼控制台复制的完整 API Key。')
    voice = values['COSYVOICE_VOICE_ID'].strip()
    if not re.fullmatch(r'[A-Za-z0-9_.-]{1,200}', voice):
        raise HTTPException(503, 'COSYVOICE_VOICE_ID 格式无效，请核对完整音色 ID。')
    model = (values.get('COSYVOICE_MODEL') or DEFAULT_MODEL).strip()
    # Normalize the display-name spelling supplied during setup.
    if model == 'cosyvoice-3.5-flash':
        model = DEFAULT_MODEL
    if not re.fullmatch(r'cosyvoice-v[0-9]+(?:\.[0-9]+)?(?:-[a-z]+)?', model):
        raise HTTPException(503, 'COSYVOICE_MODEL 无效，请填写完整模型标识。')
    region = (values.get('COSYVOICE_REGION') or 'cn-beijing').strip()
    if region not in REGIONAL_HOSTS:
        raise HTTPException(503, 'COSYVOICE_REGION 需为 cn-beijing 或 ap-southeast-1。')
    workspace = (values.get('COSYVOICE_WORKSPACE_ID') or '').strip()
    if workspace and not re.fullmatch(r'[A-Za-z0-9-]{1,100}', workspace):
        raise HTTPException(503, 'COSYVOICE_WORKSPACE_ID 格式无效。')
    host = f'{workspace}.{region}.maas.aliyuncs.com' if workspace else REGIONAL_HOSTS[region]
    return CosyVoiceSettings(api_key, voice, model, region, host)


def provider_failure(code: str) -> HTTPException:
    # Do not forward upstream error text, which may echo request parameters.
    code = code.lower()
    if any(word in code for word in ('apikey', 'auth', 'forbidden')):
        return HTTPException(502, 'CosyVoice 凭据验证失败，请核对百炼 API Key 与地域。')
    if any(word in code for word in ('quota', 'throttl', 'limit', 'balance')):
        return HTTPException(503, 'CosyVoice 请求受限，请检查账户额度或稍后重试。')
    return HTTPException(502, 'CosyVoice 合成失败，请核对音色状态、绑定模型与地域后重试。')


async def collect_audio(socket, task_id: str, text: str, started_at: float) -> tuple[bytes, int]:
    audio = bytearray()
    started = False
    first_audio_ms = 0
    async for message in socket:
        if message.type == aiohttp.WSMsgType.BINARY:
            if not started:
                raise HTTPException(502, 'CosyVoice 音频返回顺序异常，请重试。')
            if not audio:
                first_audio_ms = round((time.perf_counter() - started_at) * 1000)
            audio.extend(message.data)
            if len(audio) > MAX_AUDIO_BYTES:
                raise HTTPException(502, 'CosyVoice 返回的音频过长，请分段提问。')
        elif message.type == aiohttp.WSMsgType.TEXT:
            try:
                event = json.loads(message.data)
                header = event['header']
                kind = header['event']
            except (ValueError, KeyError, TypeError):
                raise HTTPException(502, 'CosyVoice 返回了无效事件，请重试。') from None
            if header.get('task_id') != task_id:
                raise HTTPException(502, 'CosyVoice 返回了不匹配的语音任务，请重试。')
            if kind == 'task-started':
                if started:
                    raise HTTPException(502, 'CosyVoice 重复启动语音任务，请重试。')
                started = True
                # Keep each text event below the provider's per-event limit.
                for offset in range(0, len(text), 1500):
                    await socket.send_json({
                        'header': {'action': 'continue-task', 'task_id': task_id, 'streaming': 'duplex'},
                        'payload': {'input': {'text': text[offset:offset + 1500]}},
                    })
                await socket.send_json({
                    'header': {'action': 'finish-task', 'task_id': task_id, 'streaming': 'duplex'},
                    'payload': {'input': {}},
                })
            elif kind == 'task-failed':
                raise provider_failure(str(header.get('error_code', 'unknown')))
            elif kind == 'task-finished':
                if not audio or len(audio) % 2 or audio[:4] in (b'RIFF', b'OggS') or audio[:3] == b'ID3':
                    raise HTTPException(502, 'CosyVoice 未返回有效的 PCM16 音频，请重试。')
                return bytes(audio), first_audio_ms
        elif message.type == aiohttp.WSMsgType.ERROR:
            raise HTTPException(502, 'CosyVoice 音频连接中断，请重试播放。')
    raise HTTPException(502, 'CosyVoice 合成尚未完成时连接已关闭，请重试播放。')


async def cosyvoice_audio(text: str, settings: CosyVoiceSettings) -> tuple[bytes, int]:
    task_id = uuid4().hex
    started_at = time.perf_counter()
    tls = ssl.create_default_context(cafile=certifi.where())
    timeout = aiohttp.ClientTimeout(total=20, connect=10)
    async with aiohttp.ClientSession(timeout=timeout, trust_env=False) as session:
        async with session.ws_connect(
            settings.websocket_url,
            headers={'Authorization': f'Bearer {settings.api_key}'},
            ssl=tls, heartbeat=15,
            timeout=aiohttp.ClientWSTimeout(ws_receive=30, ws_close=3),
        ) as socket:
            await socket.send_json({
                'header': {'action': 'run-task', 'task_id': task_id, 'streaming': 'duplex'},
                'payload': {
                    'task_group': 'audio', 'task': 'tts', 'function': 'SpeechSynthesizer',
                    'model': settings.model,
                    'parameters': {
                        'text_type': 'PlainText', 'voice': settings.voice_id,
                        'format': 'pcm', 'sample_rate': PCM_SAMPLE_RATE,
                        'volume': 50, 'rate': 1, 'pitch': 1, 'enable_ssml': False,
                    },
                    'input': {},
                },
            })
            return await collect_audio(socket, task_id, text, started_at)


async def convert_to_pcm(mp3: Path) -> bytes:
    executable = shutil.which('ffmpeg') or imageio_ffmpeg.get_ffmpeg_exe()
    process = await asyncio.create_subprocess_exec(
        executable, '-hide_banner', '-loglevel', 'error', '-nostdin',
        '-i', str(mp3), '-ac', '1', '-ar', '16000', '-c:a', 'pcm_s16le', '-f', 's16le', 'pipe:1',
        stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.PIPE,
    )
    try:
        pcm, _ = await asyncio.wait_for(process.communicate(), timeout=20)
    except BaseException:
        if process.returncode is None:
            process.kill()
        await process.wait()
        raise
    if process.returncode != 0 or not pcm or len(pcm) % 2:
        raise HTTPException(502, '语音格式转换失败，请重试。')
    return pcm


async def synthesize(text: str) -> tuple[bytes, dict[str, str]]:
    settings = cosyvoice_settings()
    started = time.perf_counter()
    try:
        pcm, first_audio_ms = await asyncio.wait_for(cosyvoice_audio(text, settings), timeout=60)
    except HTTPException:
        raise
    except TimeoutError:
        raise HTTPException(504, 'CosyVoice 语音合成超时，请重试播放。') from None
    except aiohttp.WSServerHandshakeError as error:
        if error.status in (401, 403):
            raise HTTPException(502, 'CosyVoice 凭据验证失败，请核对百炼 API Key 与地域。') from None
        if error.status == 429:
            raise HTTPException(503, 'CosyVoice 请求过于频繁，请稍后重试。') from None
        raise HTTPException(502, f'CosyVoice 暂时无法连接（HTTP {error.status}），请重试。') from None
    except aiohttp.ClientError:
        raise HTTPException(502, 'CosyVoice 网络连接失败，请检查网络后重试。') from None
    tts_ms = round((time.perf_counter() - started) * 1000)
    return pcm, {
        'X-Audio-Sample-Rate': str(PCM_SAMPLE_RATE), 'X-Audio-Channels': '1',
        'X-TTS-Ms': str(tts_ms), 'X-Convert-Ms': '0',
        'X-TTS-First-Audio-Ms': str(first_audio_ms),
        'X-TTS-Provider': 'cosyvoice', 'X-TTS-Model': settings.model,
        'X-Audio-Duration-Ms': str(round(len(pcm) / 32)),
    }
