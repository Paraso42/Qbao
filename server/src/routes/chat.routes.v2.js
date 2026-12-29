'use strict';

const fs = require('fs');
const path = require('path');
const multer = require('multer');
const { pool } = require('../db');
const { requireAuth } = require('../middleware');
const { asyncHandler, ApiError } = require('../lib/errorHandler');
const { validate } = require('../lib/validate');
const {
  chatIdParamsSchema,
  chatMessageIdParamsSchema,
  chatFriendIdParamsSchema,
  chatRequestIdParamsSchema,
  chatUserSearchQuerySchema,
  friendRequestBodySchema,
  createRoomSchema,
  listMessagesQuerySchema,
  sendMessageSchema,
  addMembersSchema,
  updateQuizSchema,
  saveQuizAttemptSchema,
} = require('../schemas/chat.schema');

const {
  CHAT_ALLOWED_EXTS,
  IMAGE_ALLOWED_EXTS,
  CHAT_MAX_FILE_BYTES,
  CHAT_MAX_IMAGE_BYTES,
  CHAT_MAX_THUMB_BYTES,
  CHAT_MAX_IMAGES_PER_MESSAGE,
} = require('../config/files');
const { sendMediaFile } = require('../lib/mediaCache');
const { mediaDownloadBudget, clientKey } = require('../lib/mediaLimits');
const { isTrustedUpload } = require('../lib/fileSniff');
// v3.37.7 加固：配额/水位/归属/回收四道闸门都在这个服务里（见该文件头注释）
const {
  CHAT_UPLOAD_DIR: chatUploadDir,
  uploadGate,
  recordAsset,
  resolveAttachments,
  bindAttachments,
  releaseMessageMedia,
} = require('../services/chatMediaService');
// 本轮复查 P0-1：附件下载必须鉴权。图片消息用 <img src> 渲染、带不了
// Authorization 头，故守卫接受「Bearer 头」或「出站签名 ticket」两种凭证。
const {
  signUrl,
  sanitizeMessageRows,
  requireAuthOrMediaToken,
} = require('../lib/mediaToken');

if (!fs.existsSync(chatUploadDir)) fs.mkdirSync(chatUploadDir, { recursive: true });

// v3.37.6：列表缩略图。
//
// 背景（「每次加载对话内图片都要很久」）：聊天列表原先直接渲染压缩后的整图
// （几百 KB）。而浏览器对一个源只开一条 HTTP/2 连接，所有图共享同一条流的
// 带宽，于是「一屏五张图」= 串行等一条流把 1MB 拉完。
// 官方聊天软件的做法都是列表只拉小图、点开才拉原图，这里照做：
//   - 客户端上传时额外生成一张长边 480 的小图（同一次请求，字段名 thumb）；
//   - 服务端把它存成 <原名>.w480.<ext>；
//   - 下载端点支持 ?w=480，命中派生图就发小图，没有就**静默回退原图**
//     （老消息没有派生图，行为与以前完全一致，不会裂图，也不需要改库表）。
const THUMB_WIDTHS = [320, 480, 640];
const THUMB_WIDTH = 480;

function thumbName(filename, w, ext) {
  const own = path.extname(filename);
  const base = own ? filename.slice(0, filename.length - own.length) : filename;
  return base + '.w' + w + (ext || own);
}

// 派生图可能换过格式（png 主图 + webp 小图），按扩展名候选表查找
function resolveThumbPath(filename, w) {
  const own = path.extname(filename).toLowerCase();
  const exts = [own].concat(IMAGE_ALLOWED_EXTS.filter((e) => e !== own));
  for (const e of exts) {
    const p = path.join(chatUploadDir, thumbName(filename, w, e));
    if (fs.existsSync(p)) return p;
  }
  return null;
}

const chatUpload = multer({
  storage: multer.diskStorage({
    destination: chatUploadDir,
    filename: function (req, file, cb) {
      let origName = file.originalname || '';
      try { origName = Buffer.from(origName, 'latin1').toString('utf8'); } catch (_) {}
      const ext = path.extname(origName || '') || '';
      file.originalname = origName;
      if (file.fieldname === 'thumb') {
        // 与主图同名 + .w480 后缀，便于下载端点按 ?w= 派生
        const main = req._qbaoMainUpload;
        if (main) return cb(null, thumbName(main, THUMB_WIDTH, ext));
      }
      const name = 'chat_' + Date.now() + '_' + Math.random().toString(36).slice(2, 8) + ext;
      if (file.fieldname === 'file') req._qbaoMainUpload = name;
      cb(null, name);
    },
  }),
  // v3.37.7：单文件上限 50MB → 20MB（学习资料级别，与文件池一致）。
  // 图片另有更严的 8MB 上限，在 handler 里按类型判定（multer 阶段拿不到类型与体积的组合）。
  limits: { fileSize: CHAT_MAX_FILE_BYTES },
  // T2 整改：扩展名白名单 + 图片/pdf magic bytes 校验，杜绝改后缀的
  // HTML/SVG 以同源静态方式被浏览器执行（存储型 XSS）。
  fileFilter: function (req, file, cb) {
    let origName = file.originalname || '';
    try { origName = Buffer.from(origName, 'latin1').toString('utf8'); } catch (_) {}
    const ext = path.extname(origName || '').toLowerCase();
    if (!CHAT_ALLOWED_EXTS.includes(ext)) {
      const error = new Error('不支持的文件类型' + (ext ? '：' + ext : '') + '；仅支持图片/PDF/Office/文本/zip');
      error.status = 422;
      return cb(error);
    }
    cb(null, true);
  },
});

// 在落盘后二次校验真实内容（multer fileFilter 阶段读不到完整文件，
// 这里在 handler 内对已落盘文件做 magic bytes 校验；不匹配则删除并 422）。
async function validateUploadedFile(file) {
  if (!file || !file.path || !fs.existsSync(file.path)) return null;
  const ext = path.extname(file.originalname || '').toLowerCase();
  if (IMAGE_ALLOWED_EXTS.includes(ext) || ext === '.pdf') {
    const fd = fs.openSync(file.path, 'r');
    const buf = Buffer.alloc(16);
    fs.readSync(fd, buf, 0, 16, 0);
    fs.closeSync(fd);
    if (!isTrustedUpload(buf, ext)) {
      try { fs.unlinkSync(file.path); } catch (_) {}
      const error = new Error('文件内容与扩展名不符，已拒绝上传');
      error.status = 422;
      throw error;
    }
  }
  return file;
}

// v3.37.7：按类型收紧单文件体积。multer 只有一个全局上限（20MB，文件与图片共用），
// 图片这条更严的线只能在落盘后判定；超限立即删除，不在盘上留痕。
function enforceTypeLimit(file) {
  const ext = path.extname(file.originalname || '').toLowerCase();
  const isImage = IMAGE_ALLOWED_EXTS.includes(ext);
  const cap = isImage ? CHAT_MAX_IMAGE_BYTES : CHAT_MAX_FILE_BYTES;
  if (file.size > cap) {
    try { fs.unlinkSync(file.path); } catch (err) { void err; }
    const mb = Math.round(cap / (1024 * 1024)) + 'MB';
    throw new ApiError(413, (isImage ? '图片' : '文件') + '超过 ' + mb + ' 上限，请压缩后再发送');
  }
  return file;
}

// 题包（quiz_pack）以及旧版多题分享（quiz_share + questions>1）共用一套作答流程。
function quizPackQuestionsOf(row) {
  const qd = row && row.quiz_data;
  const qs = qd && Array.isArray(qd.questions) ? qd.questions : [];
  if (row && row.msg_type === 'quiz_pack') return qs;
  if (row && (row.msg_type === 'quiz_share' || row.msg_type === 'bank_share') && qs.length > 1) return qs;
  return [];
}

function quizAttemptFromRow(row) {
  if (!row) return null;
  return {
    message_id: row.message_id,
    user_id: row.user_id,
    user_answers: row.user_answers || [],
    current_idx: row.current_idx || 0,
    status: row.status || 'in_progress',
    completed_at: row.completed_at || null,
    updated_at: row.updated_at || null,
  };
}

// 每条消息只带当前用户自己的作答，避免群聊里互相看到/覆盖别人的进度。
async function attachMyQuizAttempts(rows, userId) {
  const ids = (rows || []).filter((r) => quizPackQuestionsOf(r).length > 0).map((r) => r.id);
  if (ids.length === 0) return rows;
  const result = await pool.query(
    `SELECT message_id, user_id, user_answers, current_idx, status, completed_at, updated_at
     FROM chat_quiz_attempts
     WHERE user_id = $1 AND message_id = ANY($2::int[])`,
    [userId, ids]
  );
  const byMessage = new Map(result.rows.map((r) => [Number(r.message_id), quizAttemptFromRow(r)]));
  for (const row of rows) row.quiz_attempt = byMessage.get(Number(row.id)) || null;
  return rows;
}

module.exports = function (app) {
  // 文件下载/预览。路径做 basename 校验，防止穿越。
  // 鉴权：Bearer 头 或 短时效签名 ticket（图片场景，见 lib/mediaToken.js）。
  app.get('/api/v1/chat/files/:filename', requireAuthOrMediaToken, asyncHandler(async (req, res) => {
    const requested = req.params.filename;
    const filename = path.basename(requested);
    if (filename !== requested || filename.includes('..')) throw new ApiError(404, '文件不存在或已删除');

    // T2：非图片类型一律作为附件下载（防 .html/.svg 等被浏览器内联渲染）
    const ext = path.extname(filename).toLowerCase();
    if (!IMAGE_ALLOWED_EXTS.includes(ext)) {
      res.setHeader('Content-Type', 'application/octet-stream');
      res.setHeader('Content-Disposition', 'attachment; filename="' + filename.replace(/"/g, '') + '"');
    }

    // v3.37.6：?w=<列表缩略图宽度> —— 票仍然按原文件名校验（URL 里那个名字），
    // w 只从固定白名单取值，取不到派生图就回退原图。
    const w = Number(req.query && req.query.w);
    let filePath = path.join(chatUploadDir, filename);
    if (THUMB_WIDTHS.indexOf(w) !== -1) {
      const thumbPath = resolveThumbPath(filename, w);
      if (thumbPath) filePath = thumbPath;
    }
    if (!fs.existsSync(filePath)) throw new ApiError(404, '文件不存在或已删除');

    // v3.37.7：流量闸门。签名 ticket 在有效期内可无限重放 —— 只靠次数限流拦不住
    // 「反复拉同一个大附件」。这里按 IP 累计窗口内实际发出的字节，超了就 429。
    // 记账发生在真正发送之前（发送是同步开始的，失败也无从回滚），宁可多算不可少算。
    const stat = fs.statSync(filePath);
    const budgetKey = clientKey(req);
    if (!mediaDownloadBudget.allows(budgetKey, stat.size)) {
      throw new ApiError(429, '下载流量已超出限制，请稍后再试');
    }
    mediaDownloadBudget.consume(budgetKey, stat.size);

    // v3.37.5：显式长缓存（文件名随机且内容不可变），替代 send 默认的 max-age=0
    sendMediaFile(res, filePath);
  }));

  app.get('/api/v1/chat/users/search', validate({ query: chatUserSearchQuerySchema }), requireAuth, asyncHandler(async (req, res) => {
    const q = (req.query.q || '').trim();
    if (!q) return res.json({ users: [] });
    // 用户输入里的 %/_ 必须按字面匹配。此前直接拼进 LIKE 模式，
    // 搜一个 % 就能枚举全站用户；用 ! 作转义符避免反斜杠的方言差异。
    const escapedQ = q.replace(/[!%_]/g, '!$&');

    const result = await pool.query(
      `SELECT id, username, display_name, avatar_url, last_seen_at
       FROM users
       WHERE id != $1 AND (username ILIKE $2 ESCAPE '!' OR display_name ILIKE $2 ESCAPE '!')
       ORDER BY CASE WHEN username ILIKE $2 ESCAPE '!' THEN 0 ELSE 1 END, username
       LIMIT 20`,
      [req.userId, '%' + escapedQ + '%']
    );
    res.json({ users: result.rows });
  }));

  app.get('/api/v1/chat/friends', requireAuth, asyncHandler(async (req, res) => {
    const result = await pool.query(
      `SELECT u.id, u.username, u.display_name, u.avatar_url, u.last_seen_at,
              f.id AS friendship_id, f.created_at AS friend_since
       FROM friendships f
       JOIN users u ON (f.user_id = u.id OR f.friend_id = u.id)
       WHERE (f.user_id = $1 OR f.friend_id = $1)
         AND f.status = 'accepted'
         AND u.id != $1
       ORDER BY u.display_name`,
      [req.userId]
    );
    res.json({ friends: result.rows });
  }));

  app.post('/api/v1/chat/friends/request', validate({ body: friendRequestBodySchema }), requireAuth, asyncHandler(async (req, res) => {
    const friendId = req.body.friendId;
    if (friendId === req.userId) throw new ApiError(422, '无效的用户ID');

    const userCheck = await pool.query('SELECT id FROM users WHERE id = $1', [friendId]);
    if (userCheck.rows.length === 0) throw new ApiError(404, '用户不存在');

    const existing = await pool.query(
      'SELECT * FROM friendships WHERE (user_id = $1 AND friend_id = $2) OR (user_id = $2 AND friend_id = $1)',
      [req.userId, friendId]
    );
    if (existing.rows.length > 0) {
      const rel = existing.rows[0];
      if (rel.status === 'accepted') throw new ApiError(422, '已经是好友');
      if (rel.status === 'pending') {
        if (rel.user_id === req.userId) throw new ApiError(422, '已发送过好友申请，请等待对方处理');
        await pool.query("UPDATE friendships SET status = 'accepted', updated_at = NOW() WHERE id = $1", [rel.id]);
        return res.json({ accepted: true, friendshipId: rel.id });
      }
      if (rel.status === 'blocked') throw new ApiError(422, '无法添加此用户');
    }

    const msg = (req.body.message || '').trim().substring(0, 200);
    const result = await pool.query(
      'INSERT INTO friendships (user_id, friend_id, status, message) VALUES ($1, $2, $3, $4) RETURNING *',
      [req.userId, friendId, 'pending', msg]
    );
    res.status(201).json({ requestId: result.rows[0].id });
  }));

  app.get('/api/v1/chat/friends/requests', requireAuth, asyncHandler(async (req, res) => {
    const result = await pool.query(
      `SELECT f.id, f.user_id AS from_user_id, f.message, f.created_at, u.username, u.display_name
       FROM friendships f
       JOIN users u ON f.user_id = u.id
       WHERE f.friend_id = $1 AND f.status = 'pending'
       ORDER BY f.created_at DESC`,
      [req.userId]
    );
    res.json({ requests: result.rows });
  }));

  app.post('/api/v1/chat/friends/requests/:id/accept', validate({ params: chatRequestIdParamsSchema }), requireAuth, asyncHandler(async (req, res) => {
    const client = await pool.connect();
    try {
      const existing = await client.query(
        'SELECT * FROM friendships WHERE id = $1 AND friend_id = $2 AND status = $3',
        [req.params.id, req.userId, 'pending']
      );
      if (existing.rows.length === 0) throw new ApiError(404, '申请不存在或已处理');

      await client.query('BEGIN');
      const rel = existing.rows[0];
      const roomResult = await client.query(
        "INSERT INTO chat_rooms (type, created_by) VALUES ('direct', $1) RETURNING id",
        [req.userId]
      );
      await client.query(
        'INSERT INTO chat_room_members (room_id, user_id) VALUES ($1, $2), ($1, $3)',
        [roomResult.rows[0].id, req.userId, rel.user_id]
      );
      await client.query(
        "INSERT INTO chat_messages (room_id, user_id, content, msg_type) VALUES ($1, $2, '你们已成为好友，开始聊天吧！', 'text')",
        [roomResult.rows[0].id, req.userId]
      );
      await client.query("UPDATE friendships SET status = 'accepted', updated_at = NOW() WHERE id = $1", [req.params.id]);
      await client.query('COMMIT');

      res.json({ accepted: true, roomId: roomResult.rows[0].id });
    } catch (e) {
      try { await client.query('ROLLBACK'); } catch (_) {}
      throw e;
    } finally {
      client.release();
    }
  }));

  app.post('/api/v1/chat/friends/requests/:id/reject', validate({ params: chatRequestIdParamsSchema }), requireAuth, asyncHandler(async (req, res) => {
    const result = await pool.query(
      "DELETE FROM friendships WHERE id = $1 AND friend_id = $2 AND status = 'pending' RETURNING id",
      [req.params.id, req.userId]
    );
    if (result.rowCount === 0) throw new ApiError(404, '申请不存在或已处理');
    res.json({ rejected: true });
  }));

  app.delete('/api/v1/chat/friends/:friendId', validate({ params: chatFriendIdParamsSchema }), requireAuth, asyncHandler(async (req, res) => {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const rel = await client.query(
        "SELECT * FROM friendships WHERE ((user_id = $1 AND friend_id = $2) OR (user_id = $2 AND friend_id = $1)) AND status = 'accepted'",
        [req.userId, req.params.friendId]
      );
      if (rel.rows.length === 0) throw new ApiError(404, '好友关系不存在');

      // 找出双方都在、且恰好只有这两人的全部直聊（历史竞态可能留下多个）。
      // 旧逻辑只移除主动删除方的成员记录，对方会留下一个只有自己的“幽灵会话”
      // 并继续收发消息，和“聊天记录将被移除”的提示也不一致。
      const roomResult = await client.query(
        `SELECT cr.id AS room_id
         FROM chat_rooms cr
         JOIN chat_room_members crm ON crm.room_id = cr.id
         WHERE cr.type = 'direct'
         GROUP BY cr.id
         HAVING COUNT(*) = 2
            AND COUNT(*) FILTER (WHERE crm.user_id IN ($1, $2)) = 2`,
        [req.userId, req.params.friendId]
      );

      // 一并清掉这对用户之间的历史申请/好友行，避免并发遗留的重复行继续生效。
      await client.query(
        'DELETE FROM friendships WHERE (user_id = $1 AND friend_id = $2) OR (user_id = $2 AND friend_id = $1)',
        [req.userId, req.params.friendId]
      );
      if (roomResult.rows.length > 0) {
        // 会话删除经外键级联清掉成员与消息，不再留下单人直聊。
        await client.query(
          'DELETE FROM chat_rooms WHERE id = ANY($1::int[])',
          [roomResult.rows.map((row) => row.room_id)]
        );
      }
      await client.query('COMMIT');
      res.json({ deleted: true });
    } catch (e) {
      try { await client.query('ROLLBACK'); } catch (_) {}
      throw e;
    } finally {
      client.release();
    }
  }));

  app.get('/api/v1/chat/rooms', requireAuth, asyncHandler(async (req, res) => {
    const result = await pool.query(
      `SELECT cr.*,
              (SELECT json_build_object(
                 'id', cm.id, 'content', cm.content, 'msg_type', cm.msg_type,
                 'user_id', cm.user_id, 'created_at', cm.created_at,
                 'sender_name', (SELECT display_name FROM users WHERE id = cm.user_id))
               FROM chat_messages cm
               WHERE cm.room_id = cr.id
               ORDER BY cm.created_at DESC LIMIT 1) AS last_message,
              (SELECT COUNT(*) FROM chat_messages cm
               WHERE cm.room_id = cr.id AND cm.user_id != $1
                 AND cm.created_at > COALESCE(
                   (SELECT crm.last_read_at FROM chat_room_members crm
                    WHERE crm.room_id = cr.id AND crm.user_id = $1), '1970-01-01')) AS unread_count
       FROM chat_rooms cr
       JOIN chat_room_members crm ON cr.id = crm.room_id
       WHERE crm.user_id = $1
       ORDER BY COALESCE(
         (SELECT cm.created_at FROM chat_messages cm WHERE cm.room_id = cr.id ORDER BY cm.created_at DESC LIMIT 1),
         cr.created_at) DESC`,
      [req.userId]
    );

    const rooms = result.rows;
    const roomIds = rooms.map((room) => room.id);
    if (roomIds.length > 0) {
      const membersResult = await pool.query(
        `SELECT crm.room_id, u.id, u.username, u.display_name, u.avatar_url, u.last_seen_at
         FROM chat_room_members crm
         JOIN users u ON crm.user_id = u.id
         WHERE crm.room_id = ANY($1::int[])`,
        [roomIds]
      );
      const membersByRoom = {};
      membersResult.rows.forEach((member) => {
        if (!membersByRoom[member.room_id]) membersByRoom[member.room_id] = [];
        membersByRoom[member.room_id].push(member);
      });
      rooms.forEach((room) => { room.members = membersByRoom[room.id] || []; });
    } else {
      rooms.forEach((room) => { room.members = []; });
    }

    res.json({ rooms });
  }));

  app.post('/api/v1/chat/rooms', validate({ body: createRoomSchema }), requireAuth, asyncHandler(async (req, res) => {
    const client = await pool.connect();
    try {
      if (req.body.type === 'direct') {
        const friendId = req.body.friendId;
        if (!friendId || friendId === req.userId) throw new ApiError(422, '无效的用户ID');

        const friendship = await client.query(
          "SELECT * FROM friendships WHERE ((user_id = $1 AND friend_id = $2) OR (user_id = $2 AND friend_id = $1)) AND status = 'accepted'",
          [req.userId, friendId]
        );
        if (friendship.rows.length === 0) throw new ApiError(422, '还不是好友，无法创建会话');

        const existingRoom = await client.query(
          `SELECT crm1.room_id
           FROM chat_room_members crm1
           JOIN chat_room_members crm2 ON crm1.room_id = crm2.room_id
           JOIN chat_rooms cr ON crm1.room_id = cr.id
           WHERE cr.type = 'direct' AND crm1.user_id = $1 AND crm2.user_id = $2`,
          [req.userId, friendId]
        );
        if (existingRoom.rows.length > 0) {
          return res.json({ roomId: existingRoom.rows[0].room_id, existed: true });
        }

        await client.query('BEGIN');
        const roomResult = await client.query("INSERT INTO chat_rooms (type, created_by) VALUES ('direct', $1) RETURNING id", [req.userId]);
        await client.query('INSERT INTO chat_room_members (room_id, user_id) VALUES ($1, $2), ($1, $3)', [roomResult.rows[0].id, req.userId, friendId]);
        await client.query("INSERT INTO chat_messages (room_id, user_id, content, msg_type) VALUES ($1, $2, '你们已成为好友，开始聊天吧！', 'text')", [roomResult.rows[0].id, req.userId]);
        await client.query('COMMIT');
        return res.status(201).json({ roomId: roomResult.rows[0].id });
      }

      if (req.body.type === 'group') {
        const groupName = (req.body.name || '群聊').trim().substring(0, 128);
        const ids = (req.body.memberIds || []).filter((id) => id !== req.userId);
        if (ids.length === 0) throw new ApiError(422, '至少需要邀请一位好友');

        for (const id of ids) {
          const check = await client.query(
            "SELECT 1 FROM friendships WHERE status = 'accepted' AND ((user_id = $1 AND friend_id = $2) OR (user_id = $2 AND friend_id = $1))",
            [req.userId, id]
          );
          if (check.rows.length === 0) throw new ApiError(422, '只能邀请好友加入群聊');
        }

        await client.query('BEGIN');
        const groupResult = await client.query('INSERT INTO chat_rooms (type, name, created_by) VALUES ($1, $2, $3) RETURNING id', ['group', groupName, req.userId]);
        const allMemberIds = [req.userId].concat(ids);
        for (const userId of allMemberIds) {
          await client.query('INSERT INTO chat_room_members (room_id, user_id) VALUES ($1, $2)', [groupResult.rows[0].id, userId]);
        }
        const userResult = await client.query('SELECT display_name FROM users WHERE id = $1', [req.userId]);
        const creatorName = userResult.rows[0] ? userResult.rows[0].display_name : '用户';
        await client.query(
          'INSERT INTO chat_messages (room_id, user_id, content, msg_type) VALUES ($1, $2, $3, $4)',
          [groupResult.rows[0].id, req.userId, creatorName + ' 创建了群聊「' + groupName + '」', 'text']
        );
        await client.query('COMMIT');
        return res.status(201).json({ roomId: groupResult.rows[0].id });
      }

      throw new ApiError(422, '无效的会话类型');
    } catch (e) {
      try { await client.query('ROLLBACK'); } catch (_) {}
      throw e;
    } finally {
      client.release();
    }
  }));

  app.get('/api/v1/chat/rooms/:roomId', validate({ params: chatIdParamsSchema }), requireAuth, asyncHandler(async (req, res) => {
    const memberCheck = await pool.query('SELECT 1 FROM chat_room_members WHERE room_id = $1 AND user_id = $2', [req.params.roomId, req.userId]);
    if (memberCheck.rows.length === 0) throw new ApiError(403, '无权查看此会话');

    const roomResult = await pool.query('SELECT * FROM chat_rooms WHERE id = $1', [req.params.roomId]);
    if (roomResult.rows.length === 0) throw new ApiError(404, '会话不存在');

    const membersResult = await pool.query(
      `SELECT u.id, u.username, u.display_name, u.avatar_url, u.last_seen_at, crm.joined_at
       FROM chat_room_members crm
       JOIN users u ON crm.user_id = u.id
       WHERE crm.room_id = $1`,
      [req.params.roomId]
    );
    const room = roomResult.rows[0];
    room.members = membersResult.rows;
    res.json({ room });
  }));

  app.post('/api/v1/chat/rooms/:roomId/leave', validate({ params: chatIdParamsSchema }), requireAuth, asyncHandler(async (req, res) => {
    const roomCheck = await pool.query("SELECT * FROM chat_rooms WHERE id = $1 AND type = 'group'", [req.params.roomId]);
    if (roomCheck.rows.length === 0) throw new ApiError(422, '只能退出群聊');

    const memberCheck = await pool.query('SELECT 1 FROM chat_room_members WHERE room_id = $1 AND user_id = $2', [req.params.roomId, req.userId]);
    if (memberCheck.rows.length === 0) throw new ApiError(403, '你不在该群聊中');

    const userResult = await pool.query('SELECT display_name FROM users WHERE id = $1', [req.userId]);
    const name = userResult.rows[0] ? userResult.rows[0].display_name : '用户';
    await pool.query('INSERT INTO chat_messages (room_id, user_id, content, msg_type) VALUES ($1, $2, $3, $4)', [req.params.roomId, req.userId, name + ' 退出了群聊', 'text']);
    await pool.query('DELETE FROM chat_room_members WHERE room_id = $1 AND user_id = $2', [req.params.roomId, req.userId]);
    res.json({ left: true });
  }));

  app.post('/api/v1/chat/rooms/:roomId/add-members', validate({ params: chatIdParamsSchema, body: addMembersSchema }), requireAuth, asyncHandler(async (req, res) => {
    const roomCheck = await pool.query("SELECT * FROM chat_rooms WHERE id = $1 AND type = 'group'", [req.params.roomId]);
    if (roomCheck.rows.length === 0) throw new ApiError(422, '只能向群聊添加成员');

    const selfCheck = await pool.query('SELECT 1 FROM chat_room_members WHERE room_id = $1 AND user_id = $2', [req.params.roomId, req.userId]);
    if (selfCheck.rows.length === 0) throw new ApiError(403, '你不在该群聊中');

    const userResult = await pool.query('SELECT display_name FROM users WHERE id = $1', [req.userId]);
    const inviterName = userResult.rows[0] ? userResult.rows[0].display_name : '用户';

    const targetIds = Array.from(new Set(req.body.userIds)).filter((uid) => uid !== req.userId);
    if (targetIds.length === 0) return res.json({ added: 0 });

    // 已在群里的成员直接跳过（即使后来解除好友，也不影响其群成员身份）；
    // 真正要新加入的人必须是邀请人的好友。此前这里只检查了存在性，
    // 任意群成员都能凭 user id 把陌生人/不存在用户塞进群聊，且后者会触发 500。
    const existingResult = await pool.query(
      'SELECT user_id FROM chat_room_members WHERE room_id = $1 AND user_id = ANY($2::int[])',
      [req.params.roomId, targetIds]
    );
    const existingIds = new Set(existingResult.rows.map((row) => row.user_id));
    const inviteIds = targetIds.filter((uid) => !existingIds.has(uid));

    let invitedNames = new Map();
    if (inviteIds.length > 0) {
      const friendResult = await pool.query(
        `SELECT u.id, u.display_name
         FROM users u
         JOIN friendships f ON f.status = 'accepted'
           AND ((f.user_id = $1 AND f.friend_id = u.id) OR (f.friend_id = $1 AND f.user_id = u.id))
         WHERE u.id = ANY($2::int[])`,
        [req.userId, inviteIds]
      );
      invitedNames = new Map(friendResult.rows.map((row) => [row.id, row.display_name]));
      if (inviteIds.some((uid) => !invitedNames.has(uid))) {
        throw new ApiError(422, '只能邀请好友加入群聊');
      }
    }

    const addedNames = [];
    for (const uid of inviteIds) {
      const inserted = await pool.query(
        'INSERT INTO chat_room_members (room_id, user_id) VALUES ($1, $2) ON CONFLICT (room_id, user_id) DO NOTHING RETURNING user_id',
        [req.params.roomId, uid]
      );
      if (inserted.rowCount > 0) addedNames.push(invitedNames.get(uid) || ('用户#' + uid));
    }

    if (addedNames.length > 0) {
      await pool.query(
        'INSERT INTO chat_messages (room_id, user_id, content, msg_type) VALUES ($1, $2, $3, $4)',
        [req.params.roomId, req.userId, inviterName + ' 邀请了 ' + addedNames.join('、') + ' 加入群聊', 'text']
      );
    }

    res.json({ added: addedNames.length });
  }));

  app.get('/api/v1/chat/rooms/:roomId/messages', validate({ params: chatIdParamsSchema, query: listMessagesQuerySchema }), requireAuth, asyncHandler(async (req, res) => {
    const memberCheck = await pool.query('SELECT 1 FROM chat_room_members WHERE room_id = $1 AND user_id = $2', [req.params.roomId, req.userId]);
    if (memberCheck.rows.length === 0) throw new ApiError(403, '无权查看此会话消息');

    const limit = req.query.limit || 50;
    const before = req.query.before || 0;
    let query = `SELECT cm.*, u.display_name AS sender_name, u.username AS sender_username
                 FROM chat_messages cm
                 LEFT JOIN users u ON cm.user_id = u.id
                 WHERE cm.room_id = $1`;
    const params = [req.params.roomId];

    if (before > 0) {
      query += ' AND cm.id < $2';
      params.push(before);
    }
    query += ' ORDER BY cm.created_at DESC LIMIT $' + (params.length + 1);
    params.push(limit);

    const result = await pool.query(query, params);
    const rows = result.rows.reverse();
    await attachMyQuizAttempts(rows, req.userId);
    res.json({ messages: sanitizeMessageRows(rows, req.sessionId) });
  }));

  app.post('/api/v1/chat/rooms/:roomId/messages', validate({ params: chatIdParamsSchema, body: sendMessageSchema }), requireAuth, asyncHandler(async (req, res) => {
    const memberCheck = await pool.query('SELECT 1 FROM chat_room_members WHERE room_id = $1 AND user_id = $2', [req.params.roomId, req.userId]);
    if (memberCheck.rows.length === 0) throw new ApiError(403, '无权在此会话发送消息');

    const finalContent = (req.body.content || '').trim();
    // 入库前去查询串：前端持有带 ticket 的签名 URL（P0-1 签名方案），
    // 若原样落库，删除附件时 basename 会带上 ?t=… 导致删不掉（残留孤儿文件）。
    const stripQuery = (u) => (typeof u === 'string' && u ? u.split('?')[0] : u);
    const finalImages = (Array.isArray(req.body.images) ? req.body.images : []).map(stripQuery).filter(Boolean);
    const finalFileInfo = req.body.file_info
      ? Object.assign({}, req.body.file_info, { url: stripQuery(req.body.file_info.url) })
      : null;
    const finalType = req.body.msg_type || 'text';

    if (finalType === 'text' && !finalContent && finalImages.length === 0 && !req.body.file_info) {
      throw new ApiError(422, '消息内容不能为空');
    }
    if (finalType === 'image' && finalImages.length === 0) throw new ApiError(422, '图片消息需要包含图片');
    if (finalType === 'file' && !req.body.file_info) throw new ApiError(422, '文件消息需要包含文件信息');
    if ((finalType === 'quiz_share' || finalType === 'bank_share' || finalType === 'quiz_pack') && !req.body.quiz_data) {
      throw new ApiError(422, '题目分享需要包含题目数据');
    }
    if (finalType === 'quiz_pack') {
      const qs = req.body.quiz_data && req.body.quiz_data.questions;
      if (!Array.isArray(qs) || qs.length < 2) throw new ApiError(422, '题包至少需要包含 2 道题目');
      if (qs.length > 500) throw new ApiError(422, '题包最多包含 500 道题目');
    }
    // v3.37.7：一条消息最多带几张图（schema 的 20 是硬上限，这里是业务上限）
    if (finalImages.length > CHAT_MAX_IMAGES_PER_MESSAGE) {
      throw new ApiError(422, '一条消息最多发送 ' + CHAT_MAX_IMAGES_PER_MESSAGE + ' 张图片');
    }

    // v3.37.7：附件归属闸门。必须在 INSERT 之前 —— 否则非法附件会留下半条消息。
    // 规则：地址必须是本站 /chat/files/ 下的文件名；文件必须真实存在（或有台账）；
    // 台账归属必须是本人（不能引用别人上传的文件）。
    const attachmentNames = await resolveAttachments(
      req.userId,
      finalImages.concat(finalFileInfo && finalFileInfo.url ? [finalFileInfo.url] : [])
    );

    const result = await pool.query(
      `INSERT INTO chat_messages (room_id, user_id, content, msg_type, images, file_info, quiz_data, reply_to)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
       RETURNING *`,
      [
        req.params.roomId,
        req.userId,
        finalContent,
        finalType,
        JSON.stringify(finalImages),
        finalFileInfo ? JSON.stringify(finalFileInfo) : null,
        req.body.quiz_data ? JSON.stringify(req.body.quiz_data) : null,
        req.body.reply_to ? JSON.stringify(req.body.reply_to) : null,
      ]
    );

    // v3.37.7：把附件绑到这条消息上（上传早于发送，所以只能发送成功后回填）——
    // 从此它不再算孤儿，改为按保留期管理。
    if (attachmentNames.length > 0) await bindAttachments(req.userId, result.rows[0].id, attachmentNames);

    await pool.query('UPDATE chat_room_members SET last_read_at = NOW() WHERE room_id = $1 AND user_id = $2', [req.params.roomId, req.userId]);

    const userResult = await pool.query('SELECT display_name, username FROM users WHERE id = $1', [req.userId]);
    const msg = result.rows[0];
    msg.sender_name = userResult.rows[0] ? userResult.rows[0].display_name : '';
    msg.sender_username = userResult.rows[0] ? userResult.rows[0].username : '';
    sanitizeMessageRows([msg], req.sessionId);

    res.status(201).json({ message: msg });
  }));

  app.post('/api/v1/chat/rooms/:roomId/read', validate({ params: chatIdParamsSchema }), requireAuth, asyncHandler(async (req, res) => {
    await pool.query('UPDATE chat_room_members SET last_read_at = NOW() WHERE room_id = $1 AND user_id = $2', [req.params.roomId, req.userId]);
    res.json({ read: true });
  }));

  app.post('/api/v1/chat/upload', requireAuth,
    // v3.37.7：配额 + 磁盘水位闸门必须排在 multer **之前** ——
    // multer 一旦跑起来字节就已经落盘了，「防刷盘」也就无从谈起。
    uploadGate(),
    chatUpload.fields([
      { name: 'file', maxCount: 1 },
      { name: 'thumb', maxCount: 1 }, // v3.37.6：可选，列表用的小图
    ]), asyncHandler(async (req, res) => {
    const files = req.files || {};
    const main = (files.file || [])[0];
    if (!main) throw new ApiError(422, '请选择文件');
    // T2：magic bytes 二次校验（fileFilter 只拦扩展名，此处验真实内容）
    await validateUploadedFile(main);
    enforceTypeLimit(main);

    const thumb = (files.thumb || [])[0];
    let keptThumb = null;
    if (thumb) {
      if (thumb.size > CHAT_MAX_THUMB_BYTES) {
        // 小图超出预期体积（正常 < 50KB）：当作没带，别让它变成绕过主图上限的口子
        try { fs.unlinkSync(thumb.path); } catch (e) { void e; }
      } else {
        try {
          await validateUploadedFile(thumb);
          keptThumb = thumb;
        } catch (e) {
          // 小图不合法不该让整次上传失败：删掉它，继续用原图
          void e;
          try { fs.unlinkSync(thumb.path); } catch (e2) { void e2; }
        }
      }
    }

    // v3.37.7：上传成功即入台账（此时 message_id 仍为空 = 孤儿，
    // 只有真正发出去才会被 bindAttachments 认领）。
    // 小图字节一并计入配额，因为它同样占用磁盘。
    await recordAsset({
      userId: req.userId,
      storedName: main.filename,
      kind: IMAGE_ALLOWED_EXTS.includes(path.extname(main.filename).toLowerCase()) ? 'image' : 'file',
      fileSize: main.size + (keptThumb ? keptThumb.size : 0),
    });

    res.json({
      url: signUrl('/api/v1/chat/files/' + main.filename, req.sessionId),
      name: main.originalname,
      size: main.size,
      mimeType: main.mimetype,
    });
  }));

  app.post('/api/v1/chat/messages/:id/revoke', validate({ params: chatMessageIdParamsSchema }), requireAuth, asyncHandler(async (req, res) => {
    const msgResult = await pool.query('SELECT * FROM chat_messages WHERE id = $1 AND user_id = $2', [req.params.id, req.userId]);
    if (msgResult.rows.length === 0) throw new ApiError(404, '消息不存在或无权撤回');

    const msg = msgResult.rows[0];
    const elapsed = Date.now() - new Date(msg.created_at).getTime();
    if (elapsed > 2 * 60 * 1000) throw new ApiError(422, '超过2分钟的消息无法撤回');

    await pool.query(
      `UPDATE chat_messages
       SET is_revoked = true,
           content = '消息已撤回',
           images = '[]'::jsonb,
           file_info = NULL,
           quiz_data = NULL,
           reply_to = NULL,
           updated_at = NOW()
       WHERE id = $1`,
      [req.params.id]
    );
    // v3.37.7：撤回即释放磁盘（附件与小图一起删），并按配额口径销账
    const released = await releaseMessageMedia(req.params.id);
    res.json({ revoked: true, releasedMedia: released });
  }));

  app.post('/api/v1/chat/messages/:id/update-quiz', validate({ params: chatMessageIdParamsSchema, body: updateQuizSchema }), requireAuth, asyncHandler(async (req, res) => {
    const msgResult = await pool.query('SELECT room_id, msg_type, quiz_data FROM chat_messages WHERE id = $1', [req.params.id]);
    if (msgResult.rows.length === 0) throw new ApiError(404, '消息不存在');

    // 越权修复：必须确认当前用户是该消息所属房间成员。
    const memberCheck = await pool.query(
      'SELECT 1 FROM chat_room_members WHERE room_id = $1 AND user_id = $2',
      [msgResult.rows[0].room_id, req.userId]
    );
    if (memberCheck.rows.length === 0) throw new ApiError(403, '无权修改此消息');

    // 题包按接收人分别保存进度；整体覆盖 quiz_data 会把题目改坏，也会让作答对不上。
    if (quizPackQuestionsOf(msgResult.rows[0]).length > 0) {
      throw new ApiError(422, '题包消息不支持整体修改');
    }

    await pool.query(
      'UPDATE chat_messages SET quiz_data = $1, updated_at = NOW() WHERE id = $2',
      [JSON.stringify(req.body.quiz_data), req.params.id]
    );
    res.json({ updated: true });
  }));

  // 题包作答进度：只允许房间成员写「自己的」记录。
  app.post('/api/v1/chat/messages/:id/quiz-attempt', validate({ params: chatMessageIdParamsSchema, body: saveQuizAttemptSchema }), requireAuth, asyncHandler(async (req, res) => {
    const msgResult = await pool.query(
      'SELECT room_id, msg_type, quiz_data, is_revoked FROM chat_messages WHERE id = $1',
      [req.params.id]
    );
    if (msgResult.rows.length === 0) throw new ApiError(404, '消息不存在');
    const msg = msgResult.rows[0];
    if (msg.is_revoked) throw new ApiError(422, '该题包已撤回');

    const memberCheck = await pool.query(
      'SELECT 1 FROM chat_room_members WHERE room_id = $1 AND user_id = $2',
      [msg.room_id, req.userId]
    );
    if (memberCheck.rows.length === 0) throw new ApiError(403, '无权作答此消息');

    const questions = quizPackQuestionsOf(msg);
    if (questions.length === 0) throw new ApiError(422, '该消息不是可作答的题包');
    if (req.body.user_answers.length !== questions.length) {
      throw new ApiError(422, '作答进度与题包题目数量不一致');
    }
    const currentIdx = req.body.current_idx === undefined ? 0 : req.body.current_idx;
    if (currentIdx >= questions.length) throw new ApiError(422, '当前题号超出题包范围');
    const status = req.body.status === 'completed' ? 'completed' : 'in_progress';

    // $5 同时写入 varchar 列并参与比较；统一转 text 防止 PostgreSQL 推断出冲突类型。
    const saved = await pool.query(
      `INSERT INTO chat_quiz_attempts
         (message_id, user_id, user_answers, current_idx, status, completed_at, updated_at)
       VALUES ($1, $2, $3::jsonb, $4, $5::text, CASE WHEN $5::text = 'completed' THEN NOW() ELSE NULL END, NOW())
       ON CONFLICT (message_id, user_id) DO UPDATE SET
         user_answers = CASE
           WHEN chat_quiz_attempts.status = 'completed' THEN chat_quiz_attempts.user_answers
           ELSE EXCLUDED.user_answers
         END,
         current_idx = CASE
           WHEN chat_quiz_attempts.status = 'completed' THEN chat_quiz_attempts.current_idx
           ELSE EXCLUDED.current_idx
         END,
         status = CASE
           WHEN chat_quiz_attempts.status = 'completed' THEN 'completed'
           ELSE EXCLUDED.status
         END,
         completed_at = CASE
           WHEN chat_quiz_attempts.status = 'completed' THEN chat_quiz_attempts.completed_at
           WHEN EXCLUDED.status = 'completed' THEN NOW()
           ELSE NULL
         END,
         updated_at = NOW()
       RETURNING message_id, user_id, user_answers, current_idx, status, completed_at, updated_at`,
      [req.params.id, req.userId, JSON.stringify(req.body.user_answers), currentIdx, status]
    );
    await pool.query('UPDATE chat_messages SET updated_at = NOW() WHERE id = $1', [req.params.id]);
    res.json({ attempt: quizAttemptFromRow(saved.rows[0]) });
  }));

  app.get('/api/v1/chat/updates', requireAuth, asyncHandler(async (req, res) => {
    const unreadResult = await pool.query(
      `SELECT COALESCE(SUM(
         (SELECT COUNT(*) FROM chat_messages cm
          WHERE cm.room_id = cr.id AND cm.user_id != $1
            AND cm.created_at > COALESCE(
              (SELECT crm.last_read_at FROM chat_room_members crm
               WHERE crm.room_id = cr.id AND crm.user_id = $1), '1970-01-01'))), 0) AS total_unread
       FROM chat_rooms cr
       JOIN chat_room_members crm ON cr.id = crm.room_id
       WHERE crm.user_id = $1`,
      [req.userId]
    );
    const totalUnread = parseInt(unreadResult.rows[0].total_unread);

    const requestsResult = await pool.query("SELECT COUNT(*) AS cnt FROM friendships WHERE friend_id = $1 AND status = 'pending'", [req.userId]);
    const pendingRequests = parseInt(requestsResult.rows[0].cnt);

    const updatedRooms = await pool.query(
      `SELECT cr.id
       FROM chat_rooms cr
       JOIN chat_room_members crm ON cr.id = crm.room_id
       WHERE crm.user_id = $1
         AND EXISTS (
           SELECT 1 FROM chat_messages cm
           WHERE cm.room_id = cr.id AND cm.updated_at > NOW() - INTERVAL '30 seconds')
       ORDER BY (SELECT MAX(cm.created_at) FROM chat_messages cm WHERE cm.room_id = cr.id) DESC`,
      [req.userId]
    );

    res.json({
      totalUnread,
      pendingRequests,
      updatedRoomIds: updatedRooms.rows.map((r) => r.id),
    });
  }));
};
