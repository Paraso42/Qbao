'use strict';

const { z } = require('zod');
const { normalizePassword, passwordPolicyError, PASSWORD_MIN, PASSWORD_MAX } = require('../lib/password');

// 账户的新密码字段。长度按 NFKC 规范化后的字符数计算；旧账号登录不使用
// 此规则，只在注册或设置新密码时执行。
const newPasswordSchema = z.string({
  required_error: '密码必填',
  invalid_type_error: '密码必须是字符串'
}).max(512, '密码过长').superRefine((value, ctx) => {
  const error = passwordPolicyError(value);
  if (error) ctx.addIssue({ code: z.ZodIssueCode.custom, message: error });
}).transform(normalizePassword);

module.exports = { newPasswordSchema, PASSWORD_MIN, PASSWORD_MAX };
