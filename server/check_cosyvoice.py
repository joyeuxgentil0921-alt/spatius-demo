"""Validate the configured custom voice and save a local spoken preview."""
import asyncio
import json
import wave
from pathlib import Path

import httpx
from fastapi import HTTPException

from speech import cosyvoice_settings, synthesize


async def main():
    settings = cosyvoice_settings()
    async with httpx.AsyncClient(timeout=httpx.Timeout(25, connect=10), trust_env=False) as client:
        response = await client.post(
            settings.customization_url,
            headers={'Authorization': f'Bearer {settings.api_key}'},
            json={'model': 'voice-enrollment', 'input': {'action': 'query_voice', 'voice_id': settings.voice_id}},
        )
    output = response.json().get('output', {}) if response.is_success else {}
    query_status = {'httpStatus': response.status_code, 'available': response.is_success}
    status = output.get('status')
    bound_model = output.get('target_model')
    if response.is_success:
        print('Voice status:', status, flush=True)
        print('Bound model:', bound_model or 'not returned', flush=True)
    else:
        print(f'Voice management query unavailable (HTTP {response.status_code}); checking synthesis directly.', flush=True)
    # Management and inference may have different availability/entitlements.
    # A failed optional lookup must not block a working synthesis endpoint.
    if status and status != 'OK':
        raise HTTPException(503, '当前音色尚不可用于合成，请在百炼控制台核对状态。')
    if bound_model and bound_model != settings.model:
        raise HTTPException(503, '音色绑定模型与 COSYVOICE_MODEL 不一致，请核对配置。')
    pcm, headers = await synthesize('你好，后采已经准备好了。你可以直接说出你的问题。')
    folder = Path(__file__).resolve().parent / 'test-results'
    folder.mkdir(exist_ok=True)
    (folder / 'cosyvoice-preview.pcm').write_bytes(pcm)
    with wave.open(str(folder / 'cosyvoice-preview.wav'), 'wb') as audio:
        audio.setnchannels(1)
        audio.setsampwidth(2)
        audio.setframerate(16000)
        audio.writeframes(pcm)
    result = {'voiceQuery': query_status, 'voiceStatus': status, 'synthesis': 'ok', 'model': settings.model, 'region': settings.region, 'pcmBytes': len(pcm), 'headers': headers}
    (folder / 'cosyvoice-check.json').write_text(json.dumps(result, ensure_ascii=False, indent=2))
    print(json.dumps(result, ensure_ascii=False), flush=True)
    print('Saved preview: server/test-results/cosyvoice-preview.wav', flush=True)


if __name__ == '__main__':
    try:
        asyncio.run(main())
    except HTTPException as error:
        print(f'Check failed ({error.status_code}): {error.detail}', flush=True)
        raise SystemExit(1) from None
    except (httpx.RequestError, ValueError, TypeError):
        print('Check failed: 音色查询连接失败或数据无效，请检查网络与地域。', flush=True)
        raise SystemExit(1) from None
