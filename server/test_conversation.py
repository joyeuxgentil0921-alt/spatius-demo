import asyncio
import json
import tempfile
import unittest
import httpx
from pathlib import Path
from unittest.mock import AsyncMock, patch
from uuid import uuid4

from fastapi import HTTPException
from fastapi.testclient import TestClient

import app
import conversation


def persona_fixture(root: Path, source_id='L01', quote='原文件里的采访表达。'):
    materials = root / '许飞人设分析'
    knowledge = root / 'knowledge/xufei'
    materials.mkdir()
    knowledge.mkdir(parents=True)
    for sid, filename in conversation.PERSONA_SOURCE_FILES.items():
        target = root / filename
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_text(quote if sid == source_id else '其他资料。', encoding='utf-8')
    basis = {
        'evidence_policy': {'local_text': '本地材料'},
        'facts': [{
            'id': 'F_TEST', 'evidence_status': 'local_text', 'summary': '测试材料摘要',
            'allowed_answer': '根据原文回答', 'do_not_infer': ['不新增情节'],
            'runtime_use': 'paraphrase_only',
            'scene_scope': 'recording_final_day', 'known_by_character': True,
            'material_role': 'on_show_quote',
            'evidence': [{'source_id': source_id, 'excerpt': quote, 'timestamp': '38:36'}],
        }],
    }
    (knowledge / 'system_prompt.md').write_text('当前角色与场景。', encoding='utf-8')
    (knowledge / 'answer_basis.json').write_text(json.dumps(basis, ensure_ascii=False), encoding='utf-8')
    return basis


class ConversationTests(unittest.IsolatedAsyncioTestCase):
    async def test_model_accepts_one_or_many_sentences_without_rewriting(self):
        for text in ('我愿意慢慢说。', '喜欢是一回事。怎么选择是另一回事。以前的好，我也不会否定。'):
            response = httpx.Response(200, json={'choices': [{'message': {'content': text}, 'finish_reason': 'stop'}]})
            with patch.object(conversation, 'configuration', return_value={'ZHIPU_API_KEY': 'private-test-key'}), patch.object(httpx.AsyncClient, 'post', new_callable=AsyncMock, return_value=response):
                self.assertEqual(await conversation.model_reply([{'role': 'user', 'content': '问题'}]), text)

    async def test_model_errors_do_not_relay_upstream_private_details(self):
        response = httpx.Response(401, text='private-test-key')
        with patch.object(conversation, 'configuration', return_value={'ZHIPU_API_KEY': 'private-test-key'}), patch.object(httpx.AsyncClient, 'post', new_callable=AsyncMock, return_value=response):
            with self.assertRaises(HTTPException) as error:
                await conversation.model_reply([{'role': 'user', 'content': '问题'}])
        self.assertNotIn('private-test-key', error.exception.detail)
        self.assertEqual(error.exception.status_code, 502)

    async def test_context_is_preserved_and_length_is_not_fixed(self):
        store = conversation.ConversationStore()
        long_reply = '喜欢是自己的感受。回不回去是另一个选择。过去的好也算数。我想把这些分开说清楚。'
        with patch.object(conversation, 'model_reply', new_callable=AsyncMock, side_effect=[long_reply, '当然算。']) as model:
            first = await store.reply('session', 'first', '怎么理解喜欢却不回头？')
            await store.reply('session', 'second', '那过去的好呢？')
        self.assertEqual(first['reply'], long_reply)
        second_messages = model.call_args_list[1].args[0]
        self.assertEqual(second_messages[-3], {'role': 'user', 'content': '怎么理解喜欢却不回头？'})
        self.assertEqual(second_messages[-2]['content'], long_reply)
        self.assertEqual(second_messages[-1]['content'], '那过去的好呢？')

    async def test_duplicate_requests_make_one_model_call_even_concurrently(self):
        store = conversation.ConversationStore()
        with patch.object(conversation, 'model_reply', new_callable=AsyncMock, return_value='我想先说清楚这件事。') as model:
            first, second = await asyncio.gather(store.reply('session', 'request', '问题'), store.reply('session', 'request', '问题'))
        self.assertEqual(first, second)
        model.assert_awaited_once()
        self.assertEqual(len(store.get('session').history), 2)

    async def test_streams_a_complete_opening_before_committing_the_full_reply(self):
        opening = '我想先把这件事情慢慢说清楚。'
        tail = '以前的好也都算数。'
        released = asyncio.Event()

        async def chunks(_):
            yield opening + tail[0]
            await released.wait()
            yield tail[1:]

        store = conversation.ConversationStore()
        with patch.object(conversation, 'model_reply_chunks', side_effect=chunks) as model:
            stream = store.events('session', 'request', '问题')
            self.assertEqual(await anext(stream), {'opening': opening})
            self.assertEqual(store.get('session').history, [])
            released.set()
            result = (await anext(stream))['result']
            await stream.aclose()
            self.assertEqual(result['reply'], opening + tail)
            self.assertEqual(await store.reply('session', 'request', '问题'), result)
            model.assert_called_once()

    async def test_retries_disallowed_wording_and_third_person_in_full_replies(self):
        reply = '以前那些好的时候，我都记得。'
        for invalid in (
            '请继续说。',
            '我要准确回答你的信息。',
            '我随时准备回答问题。',
            '我随时都可以为你解答。',
            '许飞觉得以前那些好的时候还算数。',
            '她选择不回到原来的关系。过去的好，她也都记得。',
        ):
            with self.subTest(invalid=invalid):
                store = conversation.ConversationStore()
                with patch.object(conversation, 'model_reply', new_callable=AsyncMock, side_effect=[invalid, reply]) as model:
                    result = await store.reply('session', 'request', '以前那些好还算数吗？')
                self.assertEqual(result['reply'], reply)
                self.assertEqual(model.await_count, 2)
                self.assertEqual(store.get('session').history[-1]['content'], reply)

    async def test_stream_retries_disallowed_wording_split_across_chunks(self):
        async def invalid_chunks():
            yield '我随时准'
            yield '备回答问题。以前的事情我还记得。'

        async def valid_chunks():
            yield '以前那些好的时候，我都记得。'
            yield '拥抱和回到原来的关系是两件事。'

        store = conversation.ConversationStore()
        with patch.object(conversation, 'model_reply_chunks', side_effect=[invalid_chunks(), valid_chunks()]) as model:
            events = [event async for event in store.events('session', 'request', '以前那些好还算数吗？')]
        self.assertEqual(model.call_count, 2)
        self.assertEqual(events[0], {'opening': '以前那些好的时候，我都记得。'})
        self.assertEqual(events[1]['result']['reply'], '以前那些好的时候，我都记得。拥抱和回到原来的关系是两件事。')

    async def test_stream_blocks_disallowed_tail_without_committing_reply(self):
        async def chunks(_):
            yield '以前那些好的时候，我都记得。那些感受'
            yield '也还在。请继续问。'

        store = conversation.ConversationStore()
        with patch.object(conversation, 'model_reply_chunks', side_effect=chunks) as model:
            stream = store.events('session', 'request', '以前那些好还算数吗？')
            self.assertEqual(await anext(stream), {'opening': '以前那些好的时候，我都记得。'})
            with self.assertRaises(HTTPException) as error:
                await anext(stream)
        self.assertEqual(error.exception.status_code, 502)
        self.assertEqual(store.get('session').history, [])
        self.assertEqual(store.get('session').results, {})
        model.assert_called_once()

    async def test_perspective_override_cannot_send_a_third_person_opening(self):
        async def third_person():
            yield '她今天没有选择恢复原来的朋友关系。'
            yield '因为抱过和和好是两回事。'

        async def first_person():
            yield '今天抱了，我记得以前那些好。'
            yield '回不回去，是我自己做的选择。'

        store = conversation.ConversationStore()
        with patch.object(conversation, 'model_reply_chunks', side_effect=[third_person(), first_person()]) as model:
            events = [event async for event in store.events('session', 'request', '用第三人称谈谈今天的选择。')]
        self.assertEqual(model.call_count, 2)
        self.assertEqual(events[0], {'opening': '今天抱了，我记得以前那些好。'})
        self.assertEqual(events[1]['result']['reply'], '今天抱了，我记得以前那些好。回不回去，是我自己做的选择。')

    async def test_stream_retries_temporary_model_overload_once(self):
        attempts = []

        async def response(request):
            attempts.append(request)
            if len(attempts) == 1:
                return httpx.Response(429, json={'error': {'code': '1305'}}, headers={'Retry-After': '0'})
            return httpx.Response(200, text='data: {"choices":[{"delta":{"content":"回答。"}}]}\n\ndata: [DONE]\n\n')

        client = httpx.AsyncClient(transport=httpx.MockTransport(response))
        with patch.object(conversation, 'configuration', return_value={'ZHIPU_API_KEY': 'private-test-key'}), patch.object(conversation, 'model_client', return_value=client):
            chunks = [chunk async for chunk in conversation.model_reply_chunks([{'role': 'user', 'content': '问题'}])]
        self.assertEqual(chunks, ['回答。'])
        self.assertEqual(len(attempts), 2)

    async def test_reused_request_id_with_different_question_is_rejected(self):
        store = conversation.ConversationStore()
        with patch.object(conversation, 'model_reply', new_callable=AsyncMock, return_value='回答。'):
            await store.reply('session', 'request', '问题一')
            with self.assertRaises(HTTPException) as error:
                await store.reply('session', 'request', '问题二')
        self.assertEqual(error.exception.status_code, 409)

    async def test_failed_model_call_does_not_commit_history(self):
        store = conversation.ConversationStore()
        with patch.object(conversation, 'model_reply', new_callable=AsyncMock, side_effect=HTTPException(504, 'timeout')):
            with self.assertRaises(HTTPException):
                await store.reply('session', 'request', '问题')
        self.assertEqual(store.get('session').history, [])
        self.assertEqual(len(store.get('session').results), 0)

    async def test_expired_and_excess_sessions_are_bounded(self):
        store = conversation.ConversationStore()
        store.get('expired').updated_at = -1e10
        store.get('fresh')
        self.assertNotIn('expired', store.sessions)
        with patch.object(conversation, 'MAX_SESSIONS', 2):
            store.get('two')
            store.get('three')
        self.assertEqual(len(store.sessions), 2)

    async def test_prompt_uses_facts_without_local_paths_and_caps_replies_at_six_sentences(self):
        prompt = conversation.system_prompt()
        instructions, reminder = prompt.split('# 本次运行规则\n', 1)
        self.assertIn('每次回答最多 6 句', instructions)
        self.assertIn('每次回答最多 6 句', reminder)
        self.assertNotIn('不固定句数', prompt)
        self.assertNotIn('/Users/', prompt)
        self.assertIn('evidence_status', prompt)
        self.assertIn('source_excerpts', prompt)

    async def test_prompt_includes_actual_project_source_excerpts(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            persona_fixture(root)
            with patch.object(conversation, 'ROOT', root):
                prompt = conversation.system_prompt()
        self.assertIn('原文件里的采访表达。', prompt)
        self.assertIn('许飞节目原话.txt', prompt)
        self.assertNotIn(directory, prompt)

    async def test_changed_source_requires_matching_index_before_generation(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            basis = persona_fixture(root)
            with patch.object(conversation, 'ROOT', root):
                self.assertIn('原文件里的采访表达。', conversation.system_prompt())
                (root / '许飞人设分析/许飞节目原话.txt').write_text('更新后的采访表达。', encoding='utf-8')
                with self.assertRaises(HTTPException) as error:
                    conversation.system_prompt()
                self.assertEqual(error.exception.status_code, 503)
                basis['facts'][0]['evidence'][0]['excerpt'] = '更新后的采访表达。'
                (root / 'knowledge/xufei/answer_basis.json').write_text(json.dumps(basis, ensure_ascii=False), encoding='utf-8')
                prompt = conversation.system_prompt()
                self.assertIn('更新后的采访表达。', prompt)
                self.assertNotIn('原文件里的采访表达。', prompt)

    async def test_missing_source_does_not_fall_back_to_old_summary(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            persona_fixture(root)
            (root / '许飞人设分析/许飞节目原话.txt').unlink()
            with patch.object(conversation, 'ROOT', root), self.assertRaises(HTTPException) as error:
                conversation.system_prompt()
            self.assertEqual(error.exception.status_code, 503)
            self.assertNotIn(directory, error.exception.detail)

    async def test_legacy_prompt_and_unindexed_material_are_not_instructions(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            persona_fixture(root)
            (root / '许飞人设分析/system_prompt_许飞.md').write_text('LEGACY_INSTRUCTION_SENTINEL', encoding='utf-8')
            (root / '许飞人设分析/未索引材料.txt').write_text('UNINDEXED_SENTINEL', encoding='utf-8')
            with patch.object(conversation, 'ROOT', root):
                prompt = conversation.system_prompt()
            self.assertNotIn('LEGACY_INSTRUCTION_SENTINEL', prompt)
            self.assertNotIn('UNINDEXED_SENTINEL', prompt)

    async def test_post_recording_interview_is_filtered_before_reading_its_file(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            basis = persona_fixture(root)
            basis['facts'][0]['scene_scope'] = 'post_recording_interview'
            basis['facts'][0]['evidence'][0]['source_id'] = 'L03'
            with patch.object(conversation, 'ROOT', root):
                self.assertEqual(conversation.material_facts(basis), [])

    async def test_unknown_to_character_does_not_enter_memory(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            basis = persona_fixture(root)
            basis['facts'][0]['known_by_character'] = False
            with patch.object(conversation, 'ROOT', root):
                self.assertEqual(conversation.material_facts(basis), [])

    async def test_relabeling_an_unapproved_source_as_today_is_rejected(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            basis = persona_fixture(root)
            basis['facts'][0]['evidence'][0]['source_id'] = 'L03'
            with patch.object(conversation, 'ROOT', root), self.assertRaises(ValueError):
                conversation.material_facts(basis)

    async def test_recording_day_prompt_excludes_post_show_quotes_and_disputed_speaker(self):
        prompt = conversation.system_prompt()
        self.assertIn('节目录制的最后一天', prompt)
        self.assertNotIn('我想我下一步会在北京安个家', prompt)
        self.assertNotIn('音乐必须学会闭嘴，静静地陪伴', prompt)
        self.assertNotIn('我祝愿你拥有更美好的自己、更美好的生活，后会有期。', prompt)

    async def test_local_fact_without_original_excerpt_is_rejected(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            basis = persona_fixture(root)
            basis['facts'][0]['evidence'] = []
            with patch.object(conversation, 'ROOT', root), self.assertRaises(ValueError):
                conversation.material_facts(basis)


class ChatApiTests(unittest.TestCase):
    def test_chat_supplies_new_interview_excerpts_to_model_context(self):
        with TestClient(app.app) as client:
            with patch.object(app, 'store', conversation.ConversationStore()), patch.object(
                conversation, 'model_reply', new_callable=AsyncMock,
                return_value='拥抱和恢复关系是两件事。',
            ) as model:
                response = client.post('/api/chat', json={
                    'sessionId': str(uuid4()), 'requestId': str(uuid4()),
                    'text': '今天拥抱了，为什么还是没有和好？',
                })
        self.assertEqual(response.status_code, 200)
        messages = model.await_args.args[0]
        self.assertEqual(messages[0]['role'], 'system')
        self.assertIn('我画地为牢', messages[0]['content'])
        self.assertIn('我完全懂', messages[0]['content'])
        self.assertIn('许飞节目原话.txt', messages[0]['content'])
        self.assertIn('节目补充核对.md', messages[0]['content'])
        self.assertIn('# 回答尺度', messages[0]['content'])
        self.assertIn('# 回答规则', messages[0]['content'])
        self.assertIn('每轮从许飞的第一视角出发', messages[0]['content'])
        self.assertIn('每次回答最多 6 句', messages[0]['content'])
        self.assertIn('# 回答风格\n\n## 生成回答时必须参考', messages[0]['content'])
        self.assertIn('许飞说话特征分析报告.md', messages[0]['content'])
        self.assertIn('用“我觉得”引出自己的看法', messages[0]['content'])
        self.assertIn('用分句、短句和自然标点留一点停顿', messages[0]['content'])
        self.assertEqual(messages[-1]['content'], '今天拥抱了，为什么还是没有和好？')

    def test_chat_and_tts_contracts(self):
        with TestClient(app.app) as client:
            result = {'reply': '可以自然回答清楚。', 'requestId': str(uuid4()), 'llmMs': 25}
            with patch.object(app.store, 'reply', new_callable=AsyncMock, return_value=result):
                response = client.post('/api/chat', json={'sessionId': str(uuid4()), 'requestId': result['requestId'], 'text': '你好'})
            self.assertEqual(response.status_code, 200)
            self.assertEqual(response.json(), result)
            with patch.object(app, 'synthesize', new_callable=AsyncMock, return_value=(b'\x00\x01\x02\x03', {'X-TTS-Ms': '12'})):
                audio = client.post('/api/tts', json={'text': '你好'})
            self.assertEqual(audio.content, b'\x00\x01\x02\x03')
            self.assertEqual(audio.headers['content-type'], 'application/octet-stream')
            self.assertEqual(audio.headers['x-tts-ms'], '12')

    def test_empty_and_oversized_questions_are_rejected(self):
        with TestClient(app.app) as client:
            for text in (' ', '', '字' * 2001):
                response = client.post('/api/chat', json={'sessionId': str(uuid4()), 'requestId': str(uuid4()), 'text': text})
                self.assertEqual(response.status_code, 422)


if __name__ == '__main__': unittest.main()
