"""Contract tests; no real credentials or upstream network calls."""
import time
import unittest
from unittest.mock import AsyncMock, patch

import httpx
from fastapi.testclient import TestClient

import app as module

CONFIG = {
    'SPATIUS_APP_ID': 'app_test',
    'SPATIUS_API_KEY': 'test-private-key',
    'SPATIUS_AVATAR_ID': 'fe13f95a-7e6f-4f71-a0c7-0759c830df69',
    'SPATIUS_REGION': 'cn-beijing',
}


class ApiContractTests(unittest.TestCase):
    def setUp(self):
        self.environment = patch.dict(module.os.environ, CONFIG, clear=True)
        self.environment.start()
        self.env_file = patch.object(module, 'dotenv_values', return_value={})
        self.env_file.start()
        self.client = TestClient(module.app)

    def tearDown(self):
        self.client.close()
        self.env_file.stop()
        self.environment.stop()

    def test_config_exposes_only_public_fields(self):
        response = self.client.get('/api/config')
        self.assertEqual(response.status_code, 200)
        self.assertEqual(set(response.json()), {'appId', 'avatarId', 'region'})
        self.assertNotIn(CONFIG['SPATIUS_API_KEY'], response.text)
        self.assertEqual(response.headers['Cache-Control'], 'no-store')

    def test_missing_config_is_actionable(self):
        with patch.dict(module.os.environ, {'SPATIUS_API_KEY': ''}):
            response = self.client.get('/api/config')
        self.assertEqual(response.status_code, 503)
        self.assertIn('SPATIUS_API_KEY', response.json()['detail'])

    def test_invalid_region_and_avatar_are_rejected(self):
        for override in ({'SPATIUS_REGION': 'invalid'}, {'SPATIUS_AVATAR_ID': 'not-a-uuid'}):
            with self.subTest(override=override), patch.dict(module.os.environ, override):
                self.assertEqual(self.client.get('/api/config').status_code, 503)

    def test_token_uses_correct_region_header_and_expiry(self):
        upstream = httpx.Response(200, json={'sessionToken': 'temporary-token'})
        with patch.object(module.httpx.AsyncClient, 'post', new_callable=AsyncMock, return_value=upstream) as post:
            response = self.client.post('/api/session-token')
        self.assertEqual(response.status_code, 200)
        args, kwargs = post.call_args
        self.assertEqual(args[0], 'https://console.cn-beijing.spatialwalk.top/v1/console/session-tokens')
        self.assertEqual(kwargs['headers'], {'X-API-Key': CONFIG['SPATIUS_API_KEY']})
        self.assertLess(abs(kwargs['json']['expireAt'] - time.time() - 900), 3)
        self.assertEqual(response.json()['sessionToken'], 'temporary-token')

    def test_upstream_failures_never_expose_response_bodies(self):
        for status in (401, 403, 429, 500):
            upstream = httpx.Response(status, text=CONFIG['SPATIUS_API_KEY'])
            with self.subTest(status=status), patch.object(module.httpx.AsyncClient, 'post', new_callable=AsyncMock, return_value=upstream):
                response = self.client.post('/api/session-token')
                self.assertGreaterEqual(response.status_code, 500)
                self.assertNotIn(CONFIG['SPATIUS_API_KEY'], response.text)

    def test_invalid_token_response_is_handled(self):
        for body in ({}, {'sessionToken': 123}, []):
            with self.subTest(body=body), patch.object(module.httpx.AsyncClient, 'post', new_callable=AsyncMock, return_value=httpx.Response(200, json=body)):
                self.assertEqual(self.client.post('/api/session-token').status_code, 502)

    def test_upstream_timeout_is_handled(self):
        with patch.object(module.httpx.AsyncClient, 'post', new_callable=AsyncMock, side_effect=httpx.ReadTimeout('timeout')):
            self.assertEqual(self.client.post('/api/session-token').status_code, 504)


if __name__ == '__main__':
    unittest.main()
