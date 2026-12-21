'use strict';

const { z } = require('zod');

const issueIdParamsSchema = z.object({
  id: z.coerce.number().int().positive(),
});

const ISSUE_CATEGORIES = ['bug', 'account', 'content', 'suggestion', 'other'];
const ISSUE_SEVERITIES = ['normal', 'blocking'];

const issueContextSchema = z.object({
  version: z.string().trim().max(32).optional(),
  platform: z.enum(['web', 'desktop', 'android', 'ios']).optional(),
  page: z.string().trim().max(64).optional(),
}).strict();

const createIssueSchema = z.object({
  title: z.string().trim().min(1, '标题不能为空').max(500, '标题不能超过500字'),
  content: z.string().trim().min(1, '内容不能为空').max(20000, '内容过长'),
  category: z.enum(ISSUE_CATEGORIES).optional(),
  severity: z.enum(ISSUE_SEVERITIES).optional(),
  context: issueContextSchema.optional(),
});

const updateIssueTitleSchema = z.object({
  title: z.string().trim().min(1, '标题不能为空').max(500, '标题不能超过500字'),
});

const issueMessageSchema = z.object({
  content: z.string().max(20000).optional(),
  images: z.array(z.string().max(1024)).max(20).optional(),
});

const issueStatusSchema = z.object({
  status: z.enum(['unread', 'read', 'resolved', 'closed']),
  reason: z.string().trim().max(500).optional(),
});

const adminIssueListQuerySchema = z.object({
  page: z.coerce.number().int().min(1).optional(),
  limit: z.coerce.number().int().min(1).max(100).optional(),
  search: z.string().trim().max(100).optional(),
  status: z.enum(['unread', 'read', 'resolved', 'closed']).optional(),
  category: z.enum(ISSUE_CATEGORIES).optional(),
});

module.exports = {
  ISSUE_CATEGORIES,
  ISSUE_SEVERITIES,
  issueIdParamsSchema,
  createIssueSchema,
  updateIssueTitleSchema,
  issueMessageSchema,
  issueStatusSchema,
  adminIssueListQuerySchema,
};
