'use strict';

// 用途隔离的子密钥。主密钥只从 runtime 读取，调用方不能直接拿它当某一种
// 凭证的签名密钥；轮换主密钥不会影响会话（会话只存随机令牌哈希）。
const crypto = require('crypto');
const runtime = require('../config/runtime');

function deriveKey(label) {
  const master = runtime.masterKey();
  if (!master) throw new Error('缺少 QBAO_MASTER_KEY');
  const out = crypto.hkdfSync(
    'sha256',
    Buffer.from(master, 'utf8'),
    Buffer.from('qbao-key-v1', 'utf8'),
    Buffer.from(String(label), 'utf8'),
    32
  );
  return Buffer.from(out);
}

module.exports = { deriveKey };
