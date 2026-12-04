import assert from 'node:assert/strict';
import { test } from 'node:test';
import { AppInsights } from '../../dist/app-insights/index.js';

test('rejects an unverified SDK without accessing its properties', (t) => {
  const warning = t.mock.method(process, 'emitWarning', () => {});
  const sdk = {
    [Symbol.toStringTag]: 'Module',
    get default() {
      assert.fail('unverified namespace default accessed');
    },
    get defaultClient() {
      assert.fail('unverified client accessed');
    },
    get setup() {
      assert.fail('unverified setup accessed');
    },
  };

  assert.deepEqual(new AppInsights(sdk).enable(true, 'connection-string', 'opal-frontend'), {
    enabled: false,
    connectionString: 'connection-string',
    cloudRoleName: 'opal-frontend',
  });
  assert.equal(warning.mock.callCount(), 1);
  assert.match(warning.mock.calls[0].arguments[0], /Unable to verify the Application Insights v3 SDK/);
  assert.deepEqual(warning.mock.calls[0].arguments[1], { code: 'OPAL_APPLICATION_INSIGHTS' });
});
