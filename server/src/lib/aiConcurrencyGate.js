'use strict';

// 进程内 AI 并发闸门：同一 Provider + API Key + 模型共享一个 FIFO 队列。
// ChatECNU 按「用户令牌 + 模型」限制并发（ecnu-max 3、ecnu-plus 5），
// 超限请求会直接收到 429；这里先排队，避免把可以等待的请求直接丢给用户。

class AiQueueError extends Error {
  constructor(message, code) {
    super(message);
    this.name = 'AiQueueError';
    this.status = 429;
    this.code = code;
    // 队列自身的拒绝不是上游 429：不应触发适配器层的 429 重试。
    this.retryable = false;
  }
}

function abortError() {
  const err = new Error('AI 请求已取消');
  err.name = 'AbortError';
  return err;
}

function createConcurrencyGate(options) {
  const maxConcurrent = Number(options && options.maxConcurrent);
  const maxQueue = Number.isFinite(Number(options && options.maxQueue))
    ? Math.max(0, Math.floor(Number(options.maxQueue)))
    : 20;
  const maxWaitMs = Number.isFinite(Number(options && options.maxWaitMs))
    ? Math.max(0, Number(options.maxWaitMs))
    : 120000;

  if (!Number.isInteger(maxConcurrent) || maxConcurrent < 1) {
    throw new Error('并发闸门 maxConcurrent 必须是正整数');
  }

  let active = 0;
  const waiters = [];

  function isIdle() {
    return active === 0 && waiters.length === 0;
  }

  function removeWaiter(waiter) {
    const idx = waiters.indexOf(waiter);
    if (idx !== -1) waiters.splice(idx, 1);
  }

  function pump() {
    while (active < maxConcurrent && waiters.length > 0) {
      const waiter = waiters.shift();
      if (waiter.done) continue;
      waiter.acquire();
    }
  }

  function acquire(signal) {
    if (signal && signal.aborted) return Promise.reject(abortError());

    return new Promise((resolve, reject) => {
      let done = false;
      let timer = null;
      let onAbort = null;
      let waiter = null;

      function cleanup() {
        if (timer) clearTimeout(timer);
        if (signal && onAbort) signal.removeEventListener('abort', onAbort);
      }

      function fail(err) {
        if (done) return;
        done = true;
        cleanup();
        removeWaiter(waiter);
        reject(err);
        pump();
      }

      waiter = {
        done: false,
        acquire() {
          if (done) return;
          done = true;
          cleanup();
          active++;
          let released = false;
          // active 已经递增，确保 resolve 完成后调度下一个等待者。
          const release = () => {
            if (released) return;
            released = true;
            active--;
            pump();
          };
          resolve(release);
          // resolve 在微任务中继续，但 active 已占位，可立即唤醒下一个等待者。
          pump();
        },
        cancel(err) {
          fail(err);
        },
      };

      // 先判断队列容量，再挂监听器/定时器，避免被立即拒绝时留下副作用。
      if (active >= maxConcurrent && waiters.length >= maxQueue) {
        done = true;
        return reject(new AiQueueError('AI 模型并发请求已满，排队数量超出上限，请稍后重试', 'AI_QUEUE_FULL'));
      }

      onAbort = () => {
        if (done) return;
        fail(abortError());
      };
      if (signal) signal.addEventListener('abort', onAbort, { once: true });

      timer = setTimeout(() => {
        if (done) return;
        fail(new AiQueueError('AI 模型并发请求排队超时，请稍后重试', 'AI_QUEUE_TIMEOUT'));
      }, maxWaitMs);

      waiters.push(waiter);
      pump();
    });
  }

  return {
    maxConcurrent,
    acquire,
    isIdle,
    stats() {
      return { active, queued: waiters.length, maxConcurrent, maxQueue, maxWaitMs };
    },
  };
}

module.exports = { createConcurrencyGate, AiQueueError };
