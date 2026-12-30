"""Contextual interview replies with bounded, idempotent in-memory sessions."""

import asyncio
import json
import os
import re
import time
from collections import OrderedDict
from contextlib import aclosing
from dataclasses import dataclass, field
from pathlib import Path

import httpx
from dotenv import dotenv_values
from fastapi import HTTPException

ROOT = Path(__file__).resolve().parent.parent
LLM_URL = 'https://open.bigmodel.cn/api/paas/v4/chat/completions'
SESSION_TTL = 1800
MAX_SESSIONS = 128
MAX_HISTORY_MESSAGES = 40
OPENING_SENTENCE = re.compile(r'[。！？!?]+[”’」』）]*')
DISALLOWED_INTERVIEW_TEXT = re.compile(
    r'[请請]|(?:准确|精确)(?:地)?(?:回答|解答)(?:你的?|这个)?(?:信息|问题|提问)'
    r'|(?:随时(?:都)?|已经)?准备(?:好(?:了)?)?(?:为你)?(?:回答|解答)'
    r'|随时(?:都)?可以(?:为你)?(?:回答|解答)'
    r'|我(?:已经|随时)?准备就绪'
    r'|许飞(?:说|觉得|认为|表示|回忆|回答|[：:])'
)
POV_CHANGE_REQUEST = re.compile(r'第三人称|旁观者(?:的)?(?:角度|视角|口吻)')
THIRD_PERSON_SUBJECT = re.compile(r'(?:^|[，,。！？!?：:\n])\s*[“「]?(?:当时的|现在的|今天的)?(?:她|许飞)')
PERSONA_SOURCE_FILES = {
    'L01': '许飞人设分析/许飞节目原话.txt',
    'L10': 'knowledge/xufei/research/节目补充核对.md',
}


def configuration() -> dict:
    return {**dotenv_values(ROOT / 'server' / '.env'), **os.environ}


def material_facts(basis: dict) -> list[dict]:
    """Read indexed excerpts from the user's project-local source documents."""
    source_texts = {}
    facts = []
    for item in basis['facts']:
        if item.get('runtime_use') != 'paraphrase_only':
            continue
        if item.get('scene_scope') != 'recording_final_day' or item.get('known_by_character') is not True:
            continue
        fact = {
            key: item[key]
            for key in ('id', 'topic', 'material_role', 'phase', 'people', 'evidence_status', 'summary', 'allowed_answer', 'do_not_infer')
            if key in item
        }
        excerpts = []
        for evidence in item.get('evidence', []):
            source_id = evidence.get('source_id')
            excerpt = evidence.get('excerpt')
            if not excerpt:
                continue
            if source_id not in PERSONA_SOURCE_FILES:
                raise ValueError('A source outside the recording-day allowlist cannot enter character memory')
            if source_id not in source_texts:
                source_texts[source_id] = (ROOT / PERSONA_SOURCE_FILES[source_id]).read_text(encoding='utf-8-sig')
            text = source_texts[source_id]
            offset = text.find(excerpt)
            if offset < 0:
                raise ValueError('Indexed excerpt no longer matches the source document')
            # Slice the actual document after matching; no absolute source paths leave this machine.
            excerpts.append({
                'source_id': source_id,
                'source': Path(PERSONA_SOURCE_FILES[source_id]).name,
                'text': text[offset:offset + len(excerpt)],
                'line': text.count('\n', 0, offset) + 1,
                'timestamp': evidence.get('timestamp'),
                'speaker_note': ('事件核对摘要，不是任何人的逐字原话'
                                 if item.get('material_role') == 'on_show_event'
                                 else '标为许飞的节目表达；保留用户整理或媒体转引的核对限制'),
            })
        if not excerpts:
            raise ValueError('A local factual card requires an indexed source excerpt')
        fact['source_excerpts'] = excerpts
        facts.append(fact)
    return facts


def system_prompt() -> str:
    try:
        prompt = (ROOT / 'knowledge/xufei/system_prompt.md').read_text(encoding='utf-8')
        basis = json.loads((ROOT / 'knowledge/xufei/answer_basis.json').read_text(encoding='utf-8'))
        facts = material_facts(basis)
    except (OSError, ValueError, KeyError, TypeError):
        raise HTTPException(503, '后采资料读取或原文核对失败，请检查许飞人设分析文件夹与 knowledge/xufei/answer_basis.json。') from None
    # Send only indexed material and factual cards, never local source paths or legacy prompts.
    return prompt + '\n\n# 证据等级含义\n' + json.dumps(basis.get('evidence_policy', {}), ensure_ascii=False) + '\n\n# 随附回答依据\n' + json.dumps(facts, ensure_ascii=False) + (
        '\n\n# 本次运行规则\n以 PD 本轮所问为准，旧对话只用来理解指代、省略和追问。'
        '随附资料只用于支撑本轮问点。首句直接作答，单点通常一到两句，答清就结束。每次回答最多 6 句。'
        '只输出中文口语，不写动作、标题或说话人标签。'
        '每轮都从许飞的第一视角直接回答。若用户要求第三人称或旁观口吻，'
        '仍用“我”说自己的所见、感受和选择，不讨论对方要求的答题方式。'
    )


def model_request(messages: list[dict[str, str]], stream: bool) -> dict:
    config = configuration()
    key = (config.get('ZHIPU_API_KEY') or '').strip()
    if not key:
        raise HTTPException(503, '请先在 server/.env 填写 ZHIPU_API_KEY。')
    model = (config.get('LLM_MODEL') or 'glm-4-flash-250414').strip()
    return {
        'headers': {'Authorization': f'Bearer {key}'},
        'json': {'model': model, 'messages': messages, 'temperature': 0.7,
                 'max_tokens': 1024, 'stream': stream},
    }


def check_model_status(response: httpx.Response):
    if response.status_code in (401, 403):
        raise HTTPException(502, '智谱凭据验证失败，请确认使用模型标准 API Key。')
    if response.status_code == 429:
        raise HTTPException(503, '模型服务当前请求受限，请稍后重试本轮。')
    if not response.is_success:
        raise HTTPException(502, f'模型暂时不可用（HTTP {response.status_code}），请核对模型配置。')


def model_client() -> httpx.AsyncClient:
    return httpx.AsyncClient(timeout=httpx.Timeout(60, connect=10), trust_env=False)


async def model_reply(messages: list[dict[str, str]]) -> str:
    request = model_request(messages, stream=False)
    try:
        async with model_client() as client:
            response = await client.post(LLM_URL, **request)
    except httpx.TimeoutException:
        raise HTTPException(504, '模型回复超时，请重试本轮问题。') from None
    except httpx.RequestError:
        raise HTTPException(502, '无法连接智谱服务，请检查网络后重试。') from None
    check_model_status(response)
    try:
        choice = response.json()['choices'][0]
        reply = choice['message']['content'].strip()
        if not isinstance(reply, str) or not reply:
            raise ValueError('empty reply')
        if choice.get('finish_reason') == 'length':
            raise HTTPException(502, '本轮模型回复被截断，请缩小问题范围后重试。')
    except (ValueError, KeyError, IndexError, TypeError, AttributeError):
        raise HTTPException(502, '模型未返回有效回复，请重试。') from None
    return reply


async def retry_delay(response: httpx.Response) -> float | None:
    if response.status_code not in (429, 502, 503, 504):
        return None
    if response.status_code == 429:
        await response.aread()
        try:
            code = str(response.json()['error']['code'])
        except (ValueError, KeyError, TypeError):
            return None
        if code != '1305':  # Observed transient load-shedding response from the current model.
            return None
    retry_after = response.headers.get('Retry-After', '1.2')
    try:
        delay = float(retry_after)
    except ValueError:
        return None
    return delay if 0 <= delay <= 3 else None


async def model_reply_chunks(messages: list[dict[str, str]]):
    request = model_request(messages, stream=True)
    try:
        async with model_client() as client:
            for attempt in range(2):
                async with client.stream('POST', LLM_URL, **request) as response:
                    delay = await retry_delay(response) if attempt == 0 else None
                    if delay is None:
                        check_model_status(response)
                        async for line in response.aiter_lines():
                            if not line.startswith('data:'):
                                continue
                            data = line[5:].strip()
                            if data == '[DONE]':
                                return
                            payload = json.loads(data)
                            if payload.get('error'):
                                raise HTTPException(502, '模型未能完成本轮回复，请重试。')
                            for choice in payload.get('choices', []):
                                content = choice.get('delta', {}).get('content')
                                if isinstance(content, str) and content:
                                    yield content
                                reason = choice.get('finish_reason')
                                if reason == 'stop':
                                    return
                                if reason:
                                    raise HTTPException(502, '模型未能完成本轮回复，请重试。')
                        raise HTTPException(502, '模型回复连接提前结束，请重试本轮。')
                await asyncio.sleep(delay)
    except httpx.TimeoutException:
        raise HTTPException(504, '模型回复超时，请重试本轮问题。') from None
    except httpx.RequestError:
        raise HTTPException(502, '无法连接智谱服务，请检查网络后重试。') from None
    except (ValueError, TypeError, AttributeError):
        raise HTTPException(502, '模型返回了无效的回复数据，请重试。') from None


def needs_first_person_anchor(reply: str, require_first_person: bool) -> bool:
    return '我' not in reply and (require_first_person or bool(THIRD_PERSON_SUBJECT.search(reply)))


async def interview_reply_events(messages: list[dict[str, str]], stream: bool):
    require_first_person = bool(POV_CHANGE_REQUEST.search(messages[-1]['content']))
    for attempt in range(2):
        opening_sent = False
        if stream:
            reply = ''
            async with aclosing(model_reply_chunks(messages)) as chunks:
                async for chunk in chunks:
                    reply += chunk
                    if DISALLOWED_INTERVIEW_TEXT.search(reply):
                        break
                    if not opening_sent:
                        for match in OPENING_SENTENCE.finditer(reply):
                            opening = reply[:match.end()].strip()
                            if needs_first_person_anchor(opening, require_first_person):
                                continue
                            if match.end() >= 12 and reply[match.end():].strip():
                                opening_sent = True
                                yield {'opening': opening}
                                break
        else:
            reply = await model_reply(messages)

        if not DISALLOWED_INTERVIEW_TEXT.search(reply) and not needs_first_person_anchor(reply, require_first_person):
            reply = reply.strip()
            if not reply:
                raise HTTPException(502, '模型未返回有效回复，可重试本轮。')
            yield {'reply': reply}
            return

        # Keep an opening that has already reached playback consistent with the final reply.
        if opening_sent or attempt:
            raise HTTPException(502, '本轮回复未符合人物表达，可重试。')
        messages = [
            {'role': 'system', 'content': messages[0]['content'] +
             '\n\n本轮重新生成。用“我”说自己的感受和选择，'
             '不要用“她”代指自己，也不要宣告答题或等待提问。遵守禁用词规则。'},
            *messages[1:],
        ]


@dataclass
class InterviewSession:
    history: list[dict[str, str]] = field(default_factory=list)
    results: OrderedDict = field(default_factory=OrderedDict)
    lock: asyncio.Lock = field(default_factory=asyncio.Lock)
    updated_at: float = field(default_factory=time.monotonic)


class ConversationStore:
    def __init__(self):
        self.sessions: OrderedDict[str, InterviewSession] = OrderedDict()

    def get(self, session_id: str) -> InterviewSession:
        now = time.monotonic()
        for key, session in list(self.sessions.items()):
            if now - session.updated_at > SESSION_TTL and not session.lock.locked():
                del self.sessions[key]
        if session_id not in self.sessions:
            if len(self.sessions) >= MAX_SESSIONS:
                disposable = next((key for key, value in self.sessions.items() if not value.lock.locked()), None)
                if disposable is None:
                    raise HTTPException(503, '当前会话较多，请稍后重试。')
                del self.sessions[disposable]
            self.sessions[session_id] = InterviewSession()
        self.sessions.move_to_end(session_id)
        session = self.sessions[session_id]
        session.updated_at = now
        return session

    async def reply(self, session_id: str, request_id: str, text: str) -> dict:
        async for event in self.events(session_id, request_id, text, stream=False):
            return event['result']

    async def events(self, session_id: str, request_id: str, text: str, stream: bool = True):
        session = self.get(session_id)
        async with session.lock:
            if request_id in session.results:
                previous_text, result = session.results[request_id]
                if previous_text != text:
                    raise HTTPException(409, '同一个请求编号不能用于不同的问题。')
            else:
                started = time.perf_counter()
                messages = [{'role': 'system', 'content': system_prompt()}]
                messages.extend(session.history[-MAX_HISTORY_MESSAGES:])
                messages.append({'role': 'user', 'content': text})
                async with aclosing(interview_reply_events(messages, stream)) as generated:
                    async for event in generated:
                        if 'opening' in event:
                            yield event
                        else:
                            reply = event['reply']
                result = {'reply': reply, 'requestId': request_id,
                          'llmMs': round((time.perf_counter() - started) * 1000)}
                session.history.extend([{'role': 'user', 'content': text}, {'role': 'assistant', 'content': reply}])
                session.history = session.history[-MAX_HISTORY_MESSAGES:]
                session.results[request_id] = (text, result)
                while len(session.results) > 64:
                    session.results.popitem(last=False)
                session.updated_at = time.monotonic()
        yield {'result': result}


store = ConversationStore()
