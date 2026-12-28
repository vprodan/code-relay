import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createClient } from '../src/client.js';

test('joins the base URL and the path', async () => {
  const urls = [];
  const client = createClient({ baseUrl: 'https://api.example.com/' }, async (url) => {
    urls.push(url);
    return {};
  });
  await client.get('/users/1');
  assert.deepEqual(urls, ['https://api.example.com/users/1']);
});

test('requires a base URL', () => {
  assert.throws(() => createClient({}), /baseUrl is required/);
});
