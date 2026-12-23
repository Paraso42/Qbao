'use strict';

const crypto = require('crypto');

// 旧版账号状态里的题库字段。新客户端只通过 /bank 写入这些内容，
// user_account_state 中永远不再带它们。
const BANK_CHAPTER_FIELDS = ['questions', 'userAnswers', 'quizSets', 'importBackups'];

function makeBankId(prefix) {
  return prefix + '_' + crypto.randomUUID().replace(/-/g, '');
}

function questionSignature(q) {
  if (!q || typeof q !== 'object') {
    try { return 'raw:' + JSON.stringify(q); } catch (e) { return 'raw:' + String(q); }
  }
  return JSON.stringify([
    q.question,
    q.type,
    q.answer,
    Array.isArray(q.options) ? q.options.join('|') : '',
  ]);
}

function hasBankFields(state) {
  if (!state || typeof state !== 'object' || Array.isArray(state)) return false;
  const chapters = state.chapters;
  if (!chapters || typeof chapters !== 'object') return false;
  for (const cid of Object.keys(chapters)) {
    const ch = chapters[cid];
    if (!ch || typeof ch !== 'object') continue;
    if (BANK_CHAPTER_FIELDS.some((f) => Object.prototype.hasOwnProperty.call(ch, f))) return true;
  }
  // 进行中的流式 AI 任务持有 quizSet 对象引用，里面同样是题面/答案。
  if (Array.isArray(state.aiTaskQueue) && state.aiTaskQueue.some((t) => t && typeof t === 'object' && t.streamSetRef !== undefined)) {
    return true;
  }
  return false;
}

function stripBankFields(state) {
  if (!state || typeof state !== 'object' || Array.isArray(state)) return state;
  const out = { ...state };
  if (state.chapters && typeof state.chapters === 'object') {
    const chapters = {};
    for (const cid of Object.keys(state.chapters)) {
      const ch = state.chapters[cid];
      if (!ch || typeof ch !== 'object' || Array.isArray(ch)) {
        chapters[cid] = ch;
        continue;
      }
      const clean = {};
      for (const f of Object.keys(ch)) {
        if (!BANK_CHAPTER_FIELDS.includes(f)) clean[f] = ch[f];
      }
      chapters[cid] = clean;
    }
    out.chapters = chapters;
  }
  if (Array.isArray(state.aiTaskQueue)) {
    out.aiTaskQueue = state.aiTaskQueue.map((t) => {
      if (!t || typeof t !== 'object' || Array.isArray(t)) return t;
      const clean = { ...t };
      delete clean.streamSetRef;
      delete clean._ssr;
      return clean;
    });
  }
  return out;
}

/**
 * 将旧版 state_json 拆为账号状态 + 题库行。
 * - 同一道题在题面和轮次中只保留一条题目行；轮次存 qid 引用。
 * - 无法匹配题面的轮次题补入题库并标注，保证任何轮次引用的 qid 都存在。
 * - 旧状态里的 userAnswers 对应题面数组，写进题目行的 answer 列。
 */
function splitLegacyState(state, makeId) {
  const idFactory = typeof makeId === 'function' ? makeId : makeBankId;
  const src = (state && typeof state === 'object' && !Array.isArray(state)) ? state : {};
  const accountState = stripBankFields(src);
  const questions = [];
  const rounds = [];
  const chapters = (src.chapters && typeof src.chapters === 'object') ? src.chapters : {};

  for (const cid of Object.keys(chapters)) {
    const ch = chapters[cid];
    if (!ch || typeof ch !== 'object' || Array.isArray(ch)) continue;
    const pool = Array.isArray(ch.questions) ? ch.questions : [];
    const answers = Array.isArray(ch.userAnswers) ? ch.userAnswers : [];
    const bySignature = new Map();
    let sort = 0;

    const addQuestion = (q, answer, append) => {
      const qid = idFactory('q');
      const row = {
        qid,
        chapterId: cid,
        sortOrder: sort++,
        payload: q,
        answer: answer === undefined ? null : answer,
      };
      questions.push(row);
      if (append) {
        // 轮次里出现、题面池里没有的题也进入题库，避免轮次引用悬空。
        bySignature.set(questionSignature(q), qid);
      } else {
        const sig = questionSignature(q);
        if (!bySignature.has(sig)) bySignature.set(sig, qid);
      }
      return qid;
    };

    for (let i = 0; i < pool.length; i++) {
      const q = pool[i];
      const qid = addQuestion(q, answers[i], false);
      const sig = questionSignature(q);
      if (!bySignature.has(sig)) bySignature.set(sig, qid);
    }

    const sets = Array.isArray(ch.quizSets) ? ch.quizSets : [];
    for (let si = 0; si < sets.length; si++) {
      const set = sets[si];
      if (!set || typeof set !== 'object' || Array.isArray(set)) continue;
      const setQuestions = Array.isArray(set.questions) ? set.questions : [];
      const qids = [];
      const setAnswers = Array.isArray(set.userAnswers) ? set.userAnswers.slice() : [];
      for (let qi = 0; qi < setQuestions.length; qi++) {
        const q = setQuestions[qi];
        const sig = questionSignature(q);
        let qid = bySignature.get(sig);
        if (!qid) qid = addQuestion(q, setAnswers[qi], true);
        qids.push(qid);
      }
      while (setAnswers.length < qids.length) setAnswers.push(null);
      const meta = {};
      for (const key of Object.keys(set)) {
        if (key === 'questions' || key === 'userAnswers' || key === 'currentIdx') continue;
        meta[key] = set[key];
      }
      rounds.push({
        rid: idFactory('r'),
        chapterId: cid,
        sortOrder: si,
        questionIds: qids,
        userAnswers: setAnswers,
        currentIdx: Number.isInteger(set.currentIdx) && set.currentIdx > 0 ? set.currentIdx : 0,
        meta,
      });
    }
  }

  return { accountState, questions, rounds };
}

module.exports = {
  BANK_CHAPTER_FIELDS,
  makeBankId,
  questionSignature,
  hasBankFields,
  stripBankFields,
  splitLegacyState,
};
