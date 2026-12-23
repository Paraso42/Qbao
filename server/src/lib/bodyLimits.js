'use strict';

// Zod 3/4 在数组校验失败时可能为每个元素累积 issue。JSON 体积上限不能阻止
// 「大量 null/短字符串组成的数组」，所以在进入路由和 schema 校验前先限制
// 单个数组的元素数，避免超大数组把一次请求放大成大量错误对象。
const MAX_JSON_ARRAY_ITEMS = 100000;

function enforceJsonArrayLimit(req, res, next) {
  const stack = [];
  if (req.body && typeof req.body === 'object') stack.push(req.body);

  while (stack.length > 0) {
    const value = stack.pop();
    if (!value || typeof value !== 'object') continue;

    if (Array.isArray(value)) {
      if (value.length > MAX_JSON_ARRAY_ITEMS) {
        return res.status(413).json({
          error: '请求中的数组不能超过 ' + MAX_JSON_ARRAY_ITEMS + ' 项',
        });
      }
      for (let i = 0; i < value.length; i++) {
        const item = value[i];
        if (item && typeof item === 'object') stack.push(item);
      }
    } else {
      for (const key of Object.keys(value)) {
        const item = value[key];
        if (item && typeof item === 'object') stack.push(item);
      }
    }
  }
  next();
}

module.exports = { enforceJsonArrayLimit, MAX_JSON_ARRAY_ITEMS };
