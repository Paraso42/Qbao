'use strict';

const runtime = require('../src/config/runtime');

const KEYS = [
  'PORT',
  'JWT_SECRET',
  'CORS_ORIGIN',
  'AUTO_ADMIN',
  'QBAO_SHUTDOWN_GRACE_MS',
  'QBAO_DESKTOP_DIR',
  'QBAO_DESKTOP_STATS',
  'GEMINI_API_KEY',
];

describe('runtime 运行环境配置', () => {
  let saved;

  beforeEach(() => {
    saved = {};
    KEYS.forEach((key) => {
      saved[key] = process.env[key];
      delete process.env[key];
    });
  });

  afterEach(() => {
    KEYS.forEach((key) => {
      if (saved[key] === undefined) delete process.env[key];
      else process.env[key] = saved[key];
    });
  });

  it('未设置环境变量时使用安全默认值', () => {
    expect(runtime.port()).toBe(3000);
    expect(runtime.jwtSecret()).toBe('');
    expect(runtime.corsOrigins()).toEqual([]);
    expect(runtime.autoAdminEnabled()).toBe(false);
    expect(runtime.shutdownGraceMs()).toBeUndefined();
    expect(runtime.desktopStatsEnabled()).toBe(true);
    expect(runtime.geminiApiKey()).toBe('');
    expect(runtime.desktopDir().endsWith('downloads')).toBe(true);
  });

  it('解析端口、CORS 白名单、可选开关与停机宽限', () => {
    process.env.PORT = '0';
    process.env.CORS_ORIGIN = ' https://a.example , ,https://b.example ';
    process.env.AUTO_ADMIN = '1';
    process.env.QBAO_SHUTDOWN_GRACE_MS = '1500';
    expect(runtime.port()).toBe(0);
    expect(runtime.corsOrigins()).toEqual(['https://a.example', 'https://b.example']);
    expect(runtime.autoAdminEnabled()).toBe(true);
    expect(runtime.shutdownGraceMs()).toBe(1500);

    process.env.PORT = 'not-a-number';
    process.env.QBAO_SHUTDOWN_GRACE_MS = '0';
    process.env.AUTO_ADMIN = '0';
    expect(runtime.port()).toBe(3000);
    expect(runtime.shutdownGraceMs()).toBeUndefined();
    expect(runtime.autoAdminEnabled()).toBe(false);
  });

  it('每次调用读取当前值，并集中提供分发与 Gemini 配置', () => {
    process.env.QBAO_DESKTOP_DIR = 'D:/fixtures/downloads';
    process.env.QBAO_DESKTOP_STATS = 'off';
    process.env.GEMINI_API_KEY = 'test-gemini-key';
    expect(runtime.desktopDir()).toBe('D:/fixtures/downloads');
    expect(runtime.desktopStatsEnabled()).toBe(false);
    expect(runtime.geminiApiKey()).toBe('test-gemini-key');

    process.env.PORT = '4100';
    expect(runtime.port()).toBe(4100);
    process.env.PORT = '4200';
    expect(runtime.port()).toBe(4200);
  });
});
