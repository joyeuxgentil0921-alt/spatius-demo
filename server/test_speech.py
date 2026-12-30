import tempfile
import unittest
import wave
import json
import time
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import AsyncMock, Mock, patch

import aiohttp
from fastapi import HTTPException

import speech

CONFIG = {'DASHSCOPE_API_KEY': 'private-test-key', 'COSYVOICE_VOICE_ID': 'cosyvoice-v3.5-flash-test-voice'}


def event(kind, task_id='test-task', **extra):
    return SimpleNamespace(type=aiohttp.WSMsgType.TEXT, data=json.dumps({'header': {'event': kind, 'task_id': task_id, **extra}}))


def binary(data):
    return SimpleNamespace(type=aiohttp.WSMsgType.BINARY, data=data)


class Socket:
    def __init__(self, messages):
        self.messages = messages
        self.send_json = AsyncMock()

    async def __aiter__(self):
        for message in self.messages:
            yield message


class Context:
    def __init__(self, value): self.value = value
    async def __aenter__(self): return self.value
    async def __aexit__(self, *_): return False


class SpeechTests(unittest.IsolatedAsyncioTestCase):
    async def test_real_ffmpeg_outputs_mono_pcm16_at_16khz(self):
        with tempfile.TemporaryDirectory() as folder:
            wav = Path(folder) / 'silence.wav'
            with wave.open(str(wav), 'wb') as audio:
                audio.setnchannels(2)
                audio.setsampwidth(2)
                audio.setframerate(48000)
                audio.writeframes(bytes(4800 * 4))
            pcm = await speech.convert_to_pcm(wav)
        self.assertEqual(len(pcm), 1600 * 2)
        self.assertFalse(any(pcm))

    async def test_synthesis_returns_raw_pcm_with_provider_metadata(self):
        with patch.object(speech, 'configuration', return_value=CONFIG), patch.object(speech, 'cosyvoice_audio', new_callable=AsyncMock, return_value=(bytes(3200), 12)):
            pcm, headers = await speech.synthesize('你好。')
        self.assertEqual(len(pcm), 3200)
        self.assertEqual(headers['X-Audio-Duration-Ms'], '100')
        self.assertEqual(headers['X-Audio-Sample-Rate'], '16000')
        self.assertEqual(headers['X-Convert-Ms'], '0')
        self.assertEqual(headers['X-TTS-Provider'], 'cosyvoice')
        self.assertEqual(headers['X-TTS-Model'], 'cosyvoice-v3.5-flash')
        self.assertNotIn(CONFIG['DASHSCOPE_API_KEY'], str(headers))

    async def test_protocol_waits_for_start_sends_finish_and_preserves_audio_chunks(self):
        socket = Socket([event('task-started'), binary(b'\x01'), binary(b'\x02\x03\x04'), event('task-finished')])
        pcm, _ = await speech.collect_audio(socket, 'test-task', '你好。', time.perf_counter())
        self.assertEqual(pcm, b'\x01\x02\x03\x04')
        messages = [call.args[0] for call in socket.send_json.call_args_list]
        self.assertEqual([item['header']['action'] for item in messages], ['continue-task', 'finish-task'])
        self.assertTrue(all(item['header']['task_id'] == 'test-task' for item in messages))
        self.assertEqual(messages[0]['payload']['input']['text'], '你好。')

    async def test_long_text_is_chunked_without_losing_content(self):
        text = '需要解释清楚的问题。' * 400
        socket = Socket([event('task-started'), binary(bytes(4)), event('task-finished')])
        await speech.collect_audio(socket, 'test-task', text, time.perf_counter())
        chunks = [call.args[0]['payload']['input']['text'] for call in socket.send_json.call_args_list if call.args[0]['header']['action'] == 'continue-task']
        self.assertEqual(''.join(chunks), text)
        self.assertTrue(all(len(chunk) <= 1500 for chunk in chunks))

    async def test_incomplete_empty_and_invalid_audio_are_rejected(self):
        sequences = [
            [event('task-started'), binary(bytes(4))],
            [event('task-started'), event('task-finished')],
            [event('task-started'), binary(bytes(3)), event('task-finished')],
            [event('task-started'), binary(b'RIFFwav-data'), event('task-finished')],
            [event('task-started', 'another-task')],
        ]
        for messages in sequences:
            with self.subTest(messages=messages), self.assertRaises(HTTPException) as error:
                await speech.collect_audio(Socket(messages), 'test-task', '问题', time.perf_counter())
            self.assertEqual(error.exception.status_code, 502)

    async def test_upstream_failure_does_not_expose_error_details(self):
        socket = Socket([event('task-failed', error_code='InvalidParameter', error_message='private-test-key')])
        with self.assertRaises(HTTPException) as error:
            await speech.collect_audio(socket, 'test-task', '问题', time.perf_counter())
        self.assertNotIn('private-test-key', error.exception.detail)

    async def test_connection_uses_selected_voice_model_and_pcm16(self):
        socket = Socket([])
        session = Mock()
        session.ws_connect.return_value = Context(socket)
        with patch.object(speech, 'configuration', return_value=CONFIG):
            settings = speech.cosyvoice_settings()
        with patch.object(speech.aiohttp, 'ClientSession', return_value=Context(session)), patch.object(speech, 'collect_audio', new_callable=AsyncMock, return_value=(bytes(4), 10)):
            await speech.cosyvoice_audio('测试', settings)
        self.assertEqual(session.ws_connect.call_args.args[0], 'wss://dashscope.aliyuncs.com/api-ws/v1/inference')
        command = socket.send_json.call_args.args[0]
        self.assertEqual(command['payload']['model'], 'cosyvoice-v3.5-flash')
        self.assertEqual(command['payload']['parameters']['voice'], CONFIG['COSYVOICE_VOICE_ID'])
        self.assertEqual(command['payload']['parameters']['format'], 'pcm')
        self.assertEqual(command['payload']['parameters']['sample_rate'], 16000)

    async def test_timeout_is_actionable(self):
        with patch.object(speech, 'configuration', return_value=CONFIG), patch.object(speech, 'cosyvoice_audio', new_callable=AsyncMock, side_effect=TimeoutError):
            with self.assertRaises(HTTPException) as error:
                await speech.synthesize('你好。')
        self.assertEqual(error.exception.status_code, 504)

    async def test_settings_require_clean_key_and_support_workspace_domain(self):
        for config in ({}, {**CONFIG, 'DASHSCOPE_API_KEY': '说明：private-test-key'}, {**CONFIG, 'COSYVOICE_REGION': 'wrong'}):
            with self.subTest(config=config), patch.object(speech, 'configuration', return_value=config), self.assertRaises(HTTPException) as error:
                speech.cosyvoice_settings()
            self.assertEqual(error.exception.status_code, 503)
        with patch.object(speech, 'configuration', return_value={**CONFIG, 'COSYVOICE_WORKSPACE_ID': 'workspace-test', 'COSYVOICE_MODEL': 'cosyvoice-3.5-flash'}):
            settings = speech.cosyvoice_settings()
        self.assertEqual(settings.model, 'cosyvoice-v3.5-flash')
        self.assertEqual(settings.host, 'workspace-test.cn-beijing.maas.aliyuncs.com')
        self.assertNotIn(CONFIG['DASHSCOPE_API_KEY'], repr(settings))


if __name__ == '__main__': unittest.main()
