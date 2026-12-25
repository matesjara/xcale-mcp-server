import { describe, it } from 'vitest';

import { runProviderConformance } from '../../../core/testing/provider-conformance';
import { cadenaxSyncProvider } from '../provider';

describe('cadenax-sync provider — conformance', () => {
  // Both tools are control-plane, so `tools/list` is empty: conformance reads the routable names.
  it('passes provider conformance with control-plane tools only', async () => {
    await runProviderConformance(cadenaxSyncProvider);
  });
});
