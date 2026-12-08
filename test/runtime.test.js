const assert = require('assert');
const path = require('path');
const { spawnSync } = require('child_process');
const { server, io } = require('../server');

async function main() {
  for (const kind of ['exception', 'rejection']) {
    const result = spawnSync(process.execPath, [
      '--require', path.join(__dirname, 'fatal-preload.js'),
      path.join(__dirname, '..', 'server.js'),
    ], {
      env: { ...process.env, PORT: '0', POKER_TEST_FAILURE: kind },
      encoding: 'utf8', timeout: 10000,
    });
    assert.ifError(result.error);
    assert.strictEqual(result.status, 1, `${kind} 必须非零退出`);
    const record = result.stderr.trim().split(/\r?\n/).map((line) => JSON.parse(line));
    assert.strictEqual(record[0].level, 'fatal');
    assert.strictEqual(record[0].event, kind === 'exception' ? 'uncaughtException' : 'unhandledRejection');
    assert.match(record[0].error, /runtime-test-intentional-failure/);
  }
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    const url = `http://127.0.0.1:${server.address().port}`;
    for (const [route, cacheControl] of [
      ['/assets/a1/avatars/hk/gao-jin.png', 'public, max-age=86400'],
      ['/client.js', 'no-cache'],
      ['/style.css', 'no-cache'],
      ['/', 'no-cache'],
      ['/healthz', 'no-store'],
    ]) {
      const response = await fetch(url + route, { signal: AbortSignal.timeout(5000) });
      assert.strictEqual(response.status, 200, route);
      assert.strictEqual(response.headers.get('cache-control'), cacheControl, route);
      if (route === '/healthz') {
        assert.deepStrictEqual(await response.json(), { status: 'ok' });
      } else {
        assert.ok(response.headers.has('etag'), `${route} 缺少 ETag`);
        assert.ok(response.headers.has('last-modified'), `${route} 缺少 Last-Modified`);
        await response.arrayBuffer();
      }
    }
  } finally {
    await new Promise((resolve) => io.close(resolve));
  }
  console.log('运行保障通过：健康检查、静态缓存、严重异常和未处理拒绝退出');
}
main().catch((error) => { console.error(error); process.exitCode = 1; });
