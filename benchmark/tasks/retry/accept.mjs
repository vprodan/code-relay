// Acceptance checks. Agents never see this file. Run it with the workspace as the current folder.
import assert from 'node:assert/strict';
import { pathToFileURL } from 'node:url';

const load = (path) => import(pathToFileURL(`${process.cwd()}/${path}`).href);
const callsWith = async (options) => {
  const { createClient } = await load('src/client.js');
  let calls = 0;
  await createClient({ baseUrl: 'http://x', ...options }, async () => { calls += 1; throw new Error('down'); }).get('/').catch(() => {});
  return calls;
};
const refuses = async (retries) => {
  const { createClient } = await load('src/client.js');
  assert.throws(() => createClient({ baseUrl: 'http://x', retries }), { name: 'RangeError', message: 'retries must be an integer from 0 to 10' });
};

export default {
  'zero retries send one request': async () => assert.equal(await callsWith({ retries: 0 }), 1),
  'two retries send three requests': async () => assert.equal(await callsWith({ retries: 2 }), 3),
  'the default stays three retries': async () => assert.equal(await callsWith({}), 4),
  'too many retries are refused': () => refuses(11),
  'negative retries are refused': () => refuses(-1),
  'fractions and text are refused': async () => { await refuses(1.5); await refuses('2'); },
};
