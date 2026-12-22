import Redis from 'ioredis';
import type { CorsChangeBus } from './cors-manager';

const CHANNEL = 'cors:allowlist:changed';

export function createRedisCorsBus(url: string): CorsChangeBus {
  const pub = new Redis(url, { lazyConnect: true, maxRetriesPerRequest: 1 });
  const sub = new Redis(url, { lazyConnect: true, maxRetriesPerRequest: 1 });
  return {
    async publish() {
      if (pub.status === 'wait') await pub.connect();
      await pub.publish(CHANNEL, String(Date.now()));
    },
    async subscribe(onChange) {
      if (sub.status === 'wait') await sub.connect();
      sub.on('message', (channel) => {
        if (channel === CHANNEL) onChange();
      });
      await sub.subscribe(CHANNEL);
    },
  };
}
