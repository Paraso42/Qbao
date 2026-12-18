'use strict';

const { createConcurrencyGate, AiQueueError } = require('../src/lib/aiConcurrencyGate');

function tick(ms = 0) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

describe('AI 并发闸门', () => {
  it('按 maxConcurrent 放行，超出部分 FIFO 排队', async () => {
    const gate = createConcurrencyGate({ maxConcurrent: 2, maxQueue: 5, maxWaitMs: 1000 });
    const order = [];
    const r1 = await gate.acquire();
    order.push('r1');
    const r2 = await gate.acquire();
    order.push('r2');

    const p3 = gate.acquire().then((release) => { order.push('r3'); return release; });
    const p4 = gate.acquire().then((release) => { order.push('r4'); return release; });
    expect(gate.stats()).toMatchObject({ active: 2, queued: 2 });

    r1();
    const r3 = await p3;
    expect(order).toEqual(['r1', 'r2', 'r3']);
    expect(gate.stats()).toMatchObject({ active: 2, queued: 1 });

    r2();
    const r4 = await p4;
    expect(order).toEqual(['r1', 'r2', 'r3', 'r4']);
    expect(gate.stats()).toMatchObject({ active: 2, queued: 0 });

    r3();
    r4();
    expect(gate.isIdle()).toBe(true);
  });

  it('队列满时返回可识别的 429，不进入排队', async () => {
    const gate = createConcurrencyGate({ maxConcurrent: 1, maxQueue: 0, maxWaitMs: 1000 });
    const release = await gate.acquire();
    await expect(gate.acquire()).rejects.toMatchObject({
      status: 429,
      code: 'AI_QUEUE_FULL',
      retryable: false,
    });
    expect(gate.stats()).toMatchObject({ active: 1, queued: 0 });
    release();
    expect(gate.isIdle()).toBe(true);
  });

  it('排队超过 maxWaitMs 后超时退出队列', async () => {
    const gate = createConcurrencyGate({ maxConcurrent: 1, maxQueue: 2, maxWaitMs: 15 });
    const release = await gate.acquire();
    await expect(gate.acquire()).rejects.toBeInstanceOf(AiQueueError);
    expect(gate.stats()).toMatchObject({ active: 1, queued: 0 });
    release();
    expect(gate.isIdle()).toBe(true);
  });

  it('等待中的请求可以被 AbortSignal 取消', async () => {
    const gate = createConcurrencyGate({ maxConcurrent: 1, maxQueue: 2, maxWaitMs: 1000 });
    const release = await gate.acquire();
    const controller = new AbortController();
    const waiting = gate.acquire(controller.signal);
    expect(gate.stats()).toMatchObject({ active: 1, queued: 1 });
    controller.abort();
    await expect(waiting).rejects.toMatchObject({ name: 'AbortError' });
    expect(gate.stats()).toMatchObject({ active: 1, queued: 0 });
    release();
  });

  it('release 幂等，重复释放不会破坏 active 计数', async () => {
    const gate = createConcurrencyGate({ maxConcurrent: 1, maxQueue: 0, maxWaitMs: 1000 });
    const release = await gate.acquire();
    release();
    release();
    await tick(1);
    expect(gate.stats().active).toBe(0);
    const again = await gate.acquire();
    again();
    expect(gate.stats().active).toBe(0);
  });
});
