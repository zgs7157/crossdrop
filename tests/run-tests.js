'use strict';

const tests = [];
function registerTest(name, fn) {
  tests.push({ name, fn });
}

require('./transfer.test.js')(registerTest);
require('./server-and-relay.test.js')(registerTest);
require('./receiver.test.js')(registerTest);
require('./confirm.test.js')(registerTest);
require('./mobile-bridge.test.js')(registerTest);

(async () => {
  let failed = 0;
  const started = Date.now();
  for (const item of tests) {
    const t0 = Date.now();
    try {
      await item.fn();
      console.log(`PASS ${item.name} (${Date.now() - t0} ms)`);
    } catch (error) {
      failed += 1;
      console.error(`FAIL ${item.name}`);
      console.error(error && error.stack ? error.stack : error);
    }
  }
  console.log(`\n单元/集成测试：共 ${tests.length} 项，通过 ${tests.length - failed} 项，失败 ${failed} 项，用时 ${((Date.now() - started) / 1000).toFixed(1)}s`);
  setTimeout(() => process.exit(failed ? 1 : 0), 200);
})();
