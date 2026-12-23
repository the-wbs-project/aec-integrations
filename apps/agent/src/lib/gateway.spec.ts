import { describe, expect, it } from 'vitest';

import { aiGatewayOptions } from './gateway';

describe('aiGatewayOptions', () => {
  it('always skips the gateway response cache', () => {
    expect(aiGatewayOptions('aeci-agent-spike')).toEqual({
      id: 'aeci-agent-spike',
      skipCache: true,
    });
  });
});
