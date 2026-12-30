"""Local configuration and short-lived Spatius session-token bridge."""

import json
import os
import time
from contextlib import aclosing
from dataclasses import dataclass
from pathlib import Path
from uuid import UUID

import httpx
from dotenv import dotenv_values
from fastapi import FastAPI, HTTPException, Request
from pydantic import BaseModel, Field, field_validator
from fastapi.responses import Response, StreamingResponse

from conversation import store
from speech import synthesize

ENV_FILE = Path(__file__).resolve().parent / '.env'
CONSOLE_HOSTS = {
    'cn-beijing': 'https://console.cn-beijing.spatialwalk.top',
    'us-west': 'https://console.us-west.spatius.ai',
    'ap-northeast': 'https://console.ap-northeast.spatius.ai',
}


@dataclass(frozen=True)
class Settings:
    app_id: str
    api_key: str
    avatar_id: str
    region: str


def get_settings() -> Settings:
    # Reload on each request so local configuration changes need no restart.
    values = {**dotenv_values(ENV_FILE), **os.environ}
    required = ('SPATIUS_APP_ID', 'SPATIUS_API_KEY', 'SPATIUS_AVATAR_ID')
    missing = [name for name in required if not (values.get(name) or '').strip()]
    if missing:
        raise HTTPException(503, f'请先在 server/.env 填写：{"、".join(missing)}。')
    region = (values.get('SPATIUS_REGION') or 'cn-beijing').strip()
    if region not in CONSOLE_HOSTS:
        raise HTTPException(503, 'SPATIUS_REGION 需为 cn-beijing、us-west 或 ap-northeast。')
    avatar_id = values['SPATIUS_AVATAR_ID'].strip()
    try:
        UUID(avatar_id)
    except ValueError:
        raise HTTPException(503, 'SPATIUS_AVATAR_ID 需填写 Prism 数字人的 UUID。') from None
    return Settings(
        app_id=values['SPATIUS_APP_ID'].strip(),
        api_key=values['SPATIUS_API_KEY'].strip(),
        avatar_id=avatar_id,
        region=region,
    )


class PublicConfig(BaseModel):
    appId: str
    avatarId: str
    region: str


class SessionToken(BaseModel):
    sessionToken: str
    expiresAt: int


class ChatRequest(BaseModel):
    sessionId: UUID
    requestId: UUID
    text: str = Field(min_length=1, max_length=2000)

    @field_validator('text')
    @classmethod
    def strip_text(cls, value: str) -> str:
        if not value.strip():
            raise ValueError('问题不能为空。')
        return value.strip()


class ChatResponse(BaseModel):
    reply: str
    requestId: str
    llmMs: int


class TtsRequest(BaseModel):
    text: str = Field(min_length=1, max_length=4000)

    @field_validator('text')
    @classmethod
    def strip_text(cls, value: str) -> str:
        if not value.strip():
            raise ValueError('朗读内容不能为空。')
        return value.strip()


app = FastAPI(title='Spatius Voice Demo', docs_url='/api/docs', redoc_url=None)


@app.middleware('http')
async def prevent_config_caching(request: Request, call_next):
    response = await call_next(request)
    response.headers['Cache-Control'] = 'no-store'
    return response


@app.get('/api/health')
def health():
    return {'status': 'ok'}


@app.get('/api/config', response_model=PublicConfig)
def public_config():
    settings = get_settings()
    return PublicConfig(appId=settings.app_id, avatarId=settings.avatar_id, region=settings.region)


@app.post('/api/session-token', response_model=SessionToken)
async def session_token():
    settings = get_settings()
    expires_at = int(time.time()) + 900
    try:
        async with httpx.AsyncClient(timeout=20.0) as client:
            response = await client.post(
                f'{CONSOLE_HOSTS[settings.region]}/v1/console/session-tokens',
                headers={'X-API-Key': settings.api_key},
                json={'expireAt': expires_at},
            )
    except httpx.TimeoutException:
        raise HTTPException(504, 'Spatius 连接超时，请稍后重试。') from None
    except httpx.RequestError:
        raise HTTPException(502, '无法连接 Spatius，请检查网络和配置区域。') from None

    # Do not relay upstream bodies: they can contain credentials or diagnostics.
    if response.status_code in (401, 403):
        raise HTTPException(502, 'Spatius 凭据验证失败，请核对 API Key 与区域是否属于同一应用。')
    if response.status_code == 429:
        raise HTTPException(503, 'Spatius 请求过于频繁，请稍后重试。')
    if not response.is_success:
        raise HTTPException(502, f'Spatius 暂时无法签发会话凭证（HTTP {response.status_code}）。')
    try:
        token = response.json().get('sessionToken')
    except (ValueError, AttributeError):
        token = None
    if not isinstance(token, str) or not token.strip():
        raise HTTPException(502, 'Spatius 未返回有效的会话凭证，请稍后重试。')
    return SessionToken(sessionToken=token, expiresAt=expires_at)


@app.post('/api/chat', response_model=ChatResponse)
async def chat(body: ChatRequest, request: Request):
    args = (str(body.sessionId), str(body.requestId), body.text)
    if 'application/x-ndjson' not in request.headers.get('accept', ''):
        return await store.reply(*args)

    async def events():
        try:
            async with aclosing(store.events(*args)) as stream:
                async for event in stream:
                    yield json.dumps(event, ensure_ascii=False) + '\n'
        except HTTPException as error:
            yield json.dumps({'error': error.detail}, ensure_ascii=False) + '\n'

    return StreamingResponse(events(), media_type='application/x-ndjson')


@app.post('/api/tts')
async def tts(body: TtsRequest):
    pcm, headers = await synthesize(body.text)
    return Response(content=pcm, media_type='application/octet-stream', headers=headers)
