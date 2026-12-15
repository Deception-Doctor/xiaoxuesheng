// server/server.js
const path = require('path');
const fastify = require('fastify')({ logger: true });
const cors = require('@fastify/cors');
const fastifyStatic = require('@fastify/static');
const db = require('./db');
const { generateLevel } = require('./services/levelGenerator');

const PORT = Number(process.env.PORT || 3000);
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD || 'admin123';

function parseWordsText(text) {
  if (!text) return [];
  return String(text)
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean)
    .map((line) => {
      const parts = line.split(/[,，\t\s]+/).filter(Boolean);
      if (parts.length < 2) return null;
      return { en: parts[0], zh: parts.slice(1).join(' ') };
    })
    .filter(Boolean);
}

function checkAdmin(req, reply) {
  const token = req.headers['x-admin-token'] || req.query.token;
  if (token !== ADMIN_PASSWORD) {
    reply.code(401).send({ error: '管理员密码错误或未登录' });
    return false;
  }
  return true;
}

async function start() {
  await db.initDb();

  await fastify.register(cors, { origin: true });
  await fastify.register(fastifyStatic, {
    root: path.join(__dirname, 'public'),
    prefix: '/',
  });

  fastify.get('/', (req, reply) => {
    return reply.sendFile('admin.html');
  });

  fastify.get('/admin', (req, reply) => {
    return reply.sendFile('admin.html');
  });

  fastify.get('/preview', (req, reply) => {
    reply.header('Cache-Control', 'no-store, no-cache, must-revalidate');
    return reply.sendFile('preview.html');
  });

  // SSE 实时推送连接池（userId -> Set<res>）
  const sseClients = new Map();
  function pushToUser(userId, event, data) {
    const set = sseClients.get(Number(userId));
    if (!set) return;
    const payload = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
    for (const res of set) {
      try {
        res.write(payload);
      } catch (_) {}
    }
  }

  fastify.get('/api/events', (req, reply) => {
    const userId = Number(req.query.userId || 0);
    if (!userId) return reply.code(400).send({ error: 'missing userId' });

    reply.hijack();
    const res = reply.raw;
    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'Access-Control-Allow-Origin': '*',
    });
    res.write(': connected\n\n');

    if (!sseClients.has(userId)) sseClients.set(userId, new Set());
    sseClients.get(userId).add(res);

    const hb = setInterval(() => {
      try { res.write(': ping\n\n'); } catch (_) {}
    }, 20000);

    req.raw.on('close', () => {
      clearInterval(hb);
      const set = sseClients.get(userId);
      if (set) {
        set.delete(res);
        if (set.size === 0) sseClients.delete(userId);
      }
    });
  });

  fastify.get('/api/health', async () => ({
    ok: true,
    app: '小学生',
    time: new Date().toISOString(),
  }));

  // 用户注册/登录（按玩家 ID 唯一性校验）
  fastify.post('/api/users/login', async (req, reply) => {
    const { deviceId, nickname, mode = 'register', currentUserId } = req.body || {};
    const cleanId = (nickname || deviceId || '').trim();
    if (!cleanId) {
      return reply.code(400).send({ error: '请输入玩家 ID' });
    }

    const existing = db.get(
      'SELECT * FROM users WHERE LOWER(device_id) = LOWER(?) OR LOWER(nickname) = LOWER(?)',
      [cleanId, cleanId]
    );

    if (mode === 'register') {
      if (existing) {
        return reply.code(409).send({ error: `玩家 ID「${cleanId}」已被使用，请换一个名称` });
      }
      const res = db.run(
        'INSERT INTO users (device_id, nickname) VALUES (?, ?)',
        [cleanId, cleanId]
      );
      const user = db.get('SELECT * FROM users WHERE id = ?', [res.lastInsertRowid]);
      return { user };
    }

    if (mode === 'rename') {
      return reply.code(403).send({ error: '玩家 ID 一经确认不可更改' });
    }

    // mode === 'login'：已有玩家凭 ID 登录
    if (!existing) {
      return reply.code(404).send({ error: `未找到玩家 ID「${cleanId}」，请先创建新玩家` });
    }
    return { user: existing };
  });

  // 搜索玩家（按玩家 ID 模糊或精确搜索）
  fastify.get('/api/users/search', async (req) => {
    const q = (req.query.q || '').trim();
    const excludeUserId = Number(req.query.excludeUserId || 0);
    if (!q) return { users: [] };

    const users = db.all(
      `SELECT u.id, u.nickname,
              COUNT(g.id) AS total_games,
              COALESCE(MAX(g.score), 0) AS best_score
       FROM users u
       LEFT JOIN games g ON g.user_id = u.id AND g.status = 'finished'
       WHERE LOWER(u.nickname) LIKE LOWER(?) AND u.id != ?
       GROUP BY u.id
       ORDER BY (LOWER(u.nickname) = LOWER(?)) DESC, u.id ASC
       LIMIT 20`,
      [`%${q}%`, excludeUserId, q]
    );
    return { users };
  });

  // 获取好友列表（含成绩排行）
  fastify.get('/api/users/:id/friends', async (req) => {
    const userId = Number(req.params.id);
    const friends = db.all(
      `SELECT u.id, u.nickname,
              COUNT(g.id) AS total_games,
              COALESCE(MAX(g.score), 0) AS best_score
       FROM friendships f
       JOIN users u ON u.id = f.friend_id
       LEFT JOIN games g ON g.user_id = u.id AND g.status = 'finished'
       WHERE f.user_id = ?
       GROUP BY u.id
       ORDER BY best_score DESC, total_games DESC`,
      [userId]
    );
    return { friends };
  });

  // 添加好友（双向绑定）
  fastify.post('/api/users/:id/friends', async (req, reply) => {
    const userId = Number(req.params.id);
    const { friendId } = req.body || {};
    const targetId = Number(friendId);
    if (!targetId || targetId === userId) {
      return reply.code(400).send({ error: '不能添加自己为好友' });
    }
    const target = db.get('SELECT id, nickname FROM users WHERE id = ?', [targetId]);
    if (!target) {
      return reply.code(404).send({ error: '未找到该玩家' });
    }
    const exists = db.get(
      'SELECT 1 FROM friendships WHERE user_id = ? AND friend_id = ?',
      [userId, targetId]
    );
    if (exists) {
      return reply.code(409).send({ error: '你们已经是好友了' });
    }
    db.run('INSERT OR IGNORE INTO friendships (user_id, friend_id) VALUES (?, ?)', [userId, targetId], false);
    db.run('INSERT OR IGNORE INTO friendships (user_id, friend_id) VALUES (?, ?)', [targetId, userId]);
    return { ok: true, friend: target };
  });

  // 删除好友
  fastify.delete('/api/users/:id/friends/:friendId', async (req) => {
    const userId = Number(req.params.id);
    const friendId = Number(req.params.friendId);
    db.run('DELETE FROM friendships WHERE user_id = ? AND friend_id = ?', [userId, friendId], false);
    db.run('DELETE FROM friendships WHERE user_id = ? AND friend_id = ?', [friendId, userId]);
    return { ok: true };
  });

  // 发起好友对战邀请（同词同布局公平对战）
  fastify.post('/api/duels', async (req, reply) => {
    const { challengerId, opponentId, bookId, count = 8 } = req.body || {};
    const cId = Number(challengerId);
    const oId = Number(opponentId);
    const bId = Number(bookId);
    if (!cId || !oId || cId === oId || !bId) {
      return reply.code(400).send({ error: '参数无效' });
    }
    const limit = Math.min(Math.max(Number(count) || 8, 4), 10);
    const words = db.all(
      'SELECT id, en, zh FROM words WHERE book_id = ? ORDER BY RANDOM() LIMIT ?',
      [bId, limit]
    );
    if (words.length < 4) {
      return reply.code(400).send({ error: '词书单词不足 4 个' });
    }
    const seed = Date.now() % 100000;
    const level = generateLevel(words, 4, seed);
    const res = db.run(
      `INSERT INTO duels (challenger_id, opponent_id, book_id, word_count, layout, seed, status)
       VALUES (?, ?, ?, ?, ?, ?, 'pending')`,
      [cId, oId, bId, words.length, JSON.stringify(level), seed]
    );
    const duel = db.get(
      `SELECT d.*, u1.nickname AS challenger_name, u2.nickname AS opponent_name
       FROM duels d
       LEFT JOIN users u1 ON u1.id = d.challenger_id
       LEFT JOIN users u2 ON u2.id = d.opponent_id
       WHERE d.id = ?`,
      [res.lastInsertRowid]
    );
    const fullDuel = { ...duel, layout: level };
    pushToUser(oId, 'duel_invite', { duel: fullDuel });
    return { duel: fullDuel };
  });

  // 查询用户相关的对战列表
  fastify.get('/api/users/:id/duels', async (req) => {
    const userId = Number(req.params.id);
    const rows = db.all(
      `SELECT d.id, d.challenger_id, d.opponent_id, d.book_id, d.word_count, d.status,
              d.challenger_score, d.challenger_duration,
              d.opponent_score, d.opponent_duration,
              d.winner_id, d.created_at,
              u1.nickname AS challenger_name,
              u2.nickname AS opponent_name,
              wb.name AS book_name
       FROM duels d
       LEFT JOIN users u1 ON u1.id = d.challenger_id
       LEFT JOIN users u2 ON u2.id = d.opponent_id
       LEFT JOIN wordbooks wb ON wb.id = d.book_id
       WHERE d.challenger_id = ? OR d.opponent_id = ?
       ORDER BY d.id DESC
       LIMIT 15`,
      [userId, userId]
    );
    return { duels: rows };
  });

  // 获取单个对战详情（含布局）
  fastify.get('/api/duels/:id', async (req, reply) => {
    const duel = db.get(
      `SELECT d.*, u1.nickname AS challenger_name, u2.nickname AS opponent_name
       FROM duels d
       LEFT JOIN users u1 ON u1.id = d.challenger_id
       LEFT JOIN users u2 ON u2.id = d.opponent_id
       WHERE d.id = ?`,
      [Number(req.params.id)]
    );
    if (!duel) return reply.code(404).send({ error: '对战不存在' });
    return { duel: { ...duel, layout: JSON.parse(duel.layout) } };
  });

  // 接受或拒绝对战邀请
  fastify.post('/api/duels/:id/respond', async (req, reply) => {
    const duelId = Number(req.params.id);
    const { userId, accept } = req.body || {};
    const duel = db.get('SELECT * FROM duels WHERE id = ?', [duelId]);
    if (!duel) return reply.code(404).send({ error: '对战不存在' });
    if (Number(duel.opponent_id) !== Number(userId)) {
      return reply.code(403).send({ error: '无权操作此邀请' });
    }
    if (duel.status !== 'pending') {
      return reply.code(400).send({ error: '该邀请已处理' });
    }
    const nextStatus = accept ? 'playing' : 'rejected';
    db.run('UPDATE duels SET status = ? WHERE id = ?', [nextStatus, duelId]);
    if (accept) {
      pushToUser(duel.challenger_id, 'duel_start', { duelId });
      pushToUser(duel.opponent_id, 'duel_start', { duelId });
    } else {
      pushToUser(duel.challenger_id, 'duel_rejected', { duelId });
    }
    return { ok: true, status: nextStatus };
  });

  // 提交对战成绩
  fastify.post('/api/duels/:id/finish', async (req, reply) => {
    const duelId = Number(req.params.id);
    const { userId, score = 0, duration = 0 } = req.body || {};
    const duel = db.get('SELECT * FROM duels WHERE id = ?', [duelId]);
    if (!duel) return reply.code(404).send({ error: '对战不存在' });

    const uid = Number(userId);
    if (uid === Number(duel.challenger_id)) {
      db.run(
        'UPDATE duels SET challenger_score = ?, challenger_duration = ? WHERE id = ?',
        [Number(score), Number(duration), duelId]
      );
    } else if (uid === Number(duel.opponent_id)) {
      db.run(
        'UPDATE duels SET opponent_score = ?, opponent_duration = ? WHERE id = ?',
        [Number(score), Number(duration), duelId]
      );
    } else {
      return reply.code(403).send({ error: '你不是该对战的参与者' });
    }

    const updated = db.get('SELECT * FROM duels WHERE id = ?', [duelId]);
    if (updated.challenger_score !== null && updated.opponent_score !== null) {
      let winnerId = 0;
      if (updated.challenger_score > updated.opponent_score) {
        winnerId = updated.challenger_id;
      } else if (updated.opponent_score > updated.challenger_score) {
        winnerId = updated.opponent_id;
      } else if (updated.challenger_duration < updated.opponent_duration) {
        winnerId = updated.challenger_id;
      } else if (updated.opponent_duration < updated.challenger_duration) {
        winnerId = updated.opponent_id;
      }
      db.run(
        "UPDATE duels SET status = 'finished', winner_id = ?, finished_at = CURRENT_TIMESTAMP WHERE id = ?",
        [winnerId, duelId]
      );
    }
    const finalDuel = db.get(
      `SELECT d.*, u1.nickname AS challenger_name, u2.nickname AS opponent_name
       FROM duels d
       LEFT JOIN users u1 ON u1.id = d.challenger_id
       LEFT JOIN users u2 ON u2.id = d.opponent_id
       WHERE d.id = ?`,
      [duelId]
    );
    if (finalDuel && finalDuel.status === 'finished') {
      pushToUser(finalDuel.challenger_id, 'duel_finish', { duel: finalDuel });
      pushToUser(finalDuel.opponent_id, 'duel_finish', { duel: finalDuel });
    }
    return { duel: finalDuel };
  });

  // 词书列表
  fastify.get('/api/wordbooks', async () => {
    const books = db.all(`
      SELECT wb.id, wb.name, wb.created_at, COUNT(w.id) AS word_count
      FROM wordbooks wb
      LEFT JOIN words w ON w.book_id = wb.id
      GROUP BY wb.id
      ORDER BY wb.id ASC
    `);
    return { wordbooks: books };
  });

  // 创建词书（支持 words 数组或 rawText）
  fastify.post('/api/wordbooks', async (req, reply) => {
    const { name, userId = 0, words = [], rawText = '' } = req.body || {};
    if (!name || !name.trim()) {
      return reply.code(400).send({ error: '请输入词书名称' });
    }
    const parsed = words.length ? words : parseWordsText(rawText);
    const res = db.run('INSERT INTO wordbooks (user_id, name) VALUES (?, ?)', [
      userId,
      name.trim(),
    ]);
    const bookId = res.lastInsertRowid;

    for (const w of parsed) {
      if (w && w.en && w.zh) {
        db.run(
          'INSERT INTO words (book_id, en, zh, phonetic, difficulty) VALUES (?, ?, ?, ?, ?)',
          [bookId, String(w.en).trim(), String(w.zh).trim(), w.phonetic || null, w.difficulty || 1],
          false
        );
      }
    }
    db.save();
    return { id: bookId, name: name.trim(), count: parsed.length };
  });

  // 修改词书名称（管理员）
  fastify.put('/api/wordbooks/:id', async (req, reply) => {
    if (!checkAdmin(req, reply)) return;
    const { id } = req.params;
    const { name } = req.body || {};
    if (!name || !name.trim()) {
      return reply.code(400).send({ error: '词书名称不能为空' });
    }
    db.run('UPDATE wordbooks SET name = ? WHERE id = ?', [name.trim(), Number(id)]);
    return { ok: true };
  });

  // 删除词书（管理员）
  fastify.delete('/api/wordbooks/:id', async (req, reply) => {
    if (!checkAdmin(req, reply)) return;
    const bookId = Number(req.params.id);
    db.run('DELETE FROM words WHERE book_id = ?', [bookId], false);
    db.run('DELETE FROM wordbooks WHERE id = ?', [bookId]);
    return { ok: true };
  });

  // 读取词书单词
  fastify.get('/api/wordbooks/:id/words', async (req) => {
    const bookId = Number(req.params.id);
    const words = db.all(
      'SELECT id, book_id, en, zh, phonetic, difficulty FROM words WHERE book_id = ? ORDER BY id ASC',
      [bookId]
    );
    return { words };
  });

  // 批量添加单词到词书（管理员或导入）
  fastify.post('/api/wordbooks/:id/words', async (req, reply) => {
    if (!checkAdmin(req, reply)) return;
    const bookId = Number(req.params.id);
    const { words = [], rawText = '', replaceAll = false } = req.body || {};
    const book = db.get('SELECT id FROM wordbooks WHERE id = ?', [bookId]);
    if (!book) return reply.code(404).send({ error: '词书不存在' });

    const parsed = words.length ? words : parseWordsText(rawText);
    if (!parsed.length) {
      return reply.code(400).send({ error: '未解析到有效单词（格式：apple 苹果）' });
    }

    if (replaceAll) {
      db.run('DELETE FROM words WHERE book_id = ?', [bookId], false);
    }

    let inserted = 0;
    for (const w of parsed) {
      if (w && w.en && w.zh) {
        db.run(
          'INSERT INTO words (book_id, en, zh, phonetic, difficulty) VALUES (?, ?, ?, ?, ?)',
          [bookId, String(w.en).trim(), String(w.zh).trim(), w.phonetic || null, w.difficulty || 1],
          false
        );
        inserted++;
      }
    }
    db.save();
    return { ok: true, inserted };
  });

  // 删除单个单词（管理员）
  fastify.delete('/api/words/:id', async (req, reply) => {
    if (!checkAdmin(req, reply)) return;
    db.run('DELETE FROM words WHERE id = ?', [Number(req.params.id)]);
    return { ok: true };
  });

  // 创建对局
  fastify.post('/api/games', async (req, reply) => {
    const { userId = 1, bookId, wordIds, count = 6, cols = 4, memoryMode = false } = req.body || {};

    let words = [];
    if (Array.isArray(wordIds) && wordIds.length > 0) {
      if (wordIds.length < 4 || wordIds.length > 10) {
        return reply.code(400).send({ error: '每局需要 4~10 个单词' });
      }
      const placeholders = wordIds.map(() => '?').join(',');
      words = db.all(
        `SELECT id, en, zh FROM words WHERE id IN (${placeholders})`,
        wordIds.map(Number)
      );
    } else if (bookId) {
      const limit = Math.min(Math.max(Number(count) || 6, 4), 10);
      words = db.all(
        'SELECT id, en, zh FROM words WHERE book_id = ? ORDER BY RANDOM() LIMIT ?',
        [Number(bookId), limit]
      );
    } else {
      return reply.code(400).send({ error: '请提供 wordIds 或 bookId' });
    }

    if (words.length < 4) {
      return reply.code(400).send({ error: '词书单词不足 4 个，请先在管理员后台添加单词' });
    }

    const seed = Date.now() % 100000;
    const level = generateLevel(words, Number(cols) || 4, seed);
    const usedIds = words.map((w) => w.id);

    const res = db.run(
      `INSERT INTO games (user_id, book_id, word_ids, layout, seed, memory_mode, status)
       VALUES (?, ?, ?, ?, ?, ?, 'playing')`,
      [
        Number(userId),
        bookId ? Number(bookId) : null,
        JSON.stringify(usedIds),
        JSON.stringify(level),
        seed,
        memoryMode ? 1 : 0,
      ]
    );

    return { gameId: res.lastInsertRowid, level, seed };
  });

  // 提交成绩与错题记录
  fastify.post('/api/games/:id/finish', async (req, reply) => {
    const gameId = Number(req.params.id);
    const { score = 0, duration = 0, mistakes = [] } = req.body || {};

    const game = db.get('SELECT * FROM games WHERE id = ?', [gameId]);
    if (!game || game.status === 'finished') {
      return reply.code(400).send({ error: '对局无效或已结算' });
    }

    const wordIds = JSON.parse(game.word_ids || '[]');
    const pairs = wordIds.length;
    if (duration < pairs * 0.8) {
      db.run('UPDATE games SET status = ? WHERE id = ?', ['invalid', gameId]);
      return reply.code(400).send({ error: '成绩异常' });
    }

    db.run(
      `UPDATE games
       SET status = 'finished', score = ?, duration = ?, mistakes = ?, finished_at = CURRENT_TIMESTAMP
       WHERE id = ?`,
      [Number(score), Number(duration), JSON.stringify(mistakes), gameId],
      false
    );

    const seenMistake = new Set();
    for (const m of mistakes) {
      const wid = Number(m.wordId || m);
      if (!wid || seenMistake.has(wid)) continue;
      seenMistake.add(wid);
      db.run(
        `INSERT INTO mistakes (user_id, word_id, count, updated_at)
         VALUES (?, ?, 1, CURRENT_TIMESTAMP)
         ON CONFLICT(user_id, word_id) DO UPDATE SET
           count = count + 1,
           updated_at = CURRENT_TIMESTAMP`,
        [game.user_id, wid],
        false
      );
    }
    db.save();
    return { ok: true };
  });

  // 用户/家长端统计看板
  fastify.get('/api/users/:id/stats', async (req) => {
    const userId = Number(req.params.id);
    const summary = db.get(
      `SELECT COUNT(*) AS totalGames,
              COALESCE(MAX(score), 0) AS bestScore,
              COALESCE(ROUND(AVG(duration), 1), 0) AS avgDuration
       FROM games
       WHERE user_id = ? AND status = 'finished'`,
      [userId]
    );
    const topMistakes = db.all(
      `SELECT m.word_id, m.count, w.en, w.zh
       FROM mistakes m
       JOIN words w ON w.id = m.word_id
       WHERE m.user_id = ?
       ORDER BY m.count DESC, m.updated_at DESC
       LIMIT 20`,
      [userId]
    );
    const recentGames = db.all(
      `SELECT id, score, duration, memory_mode, finished_at
       FROM games
       WHERE user_id = ? AND status = 'finished'
       ORDER BY id DESC
       LIMIT 10`,
      [userId]
    );
    return { summary, topMistakes, recentGames };
  });

  // 管理员登录校验
  fastify.post('/api/admin/login', async (req, reply) => {
    const { password } = req.body || {};
    if (password !== ADMIN_PASSWORD) {
      return reply.code(401).send({ error: '密码错误' });
    }
    return { ok: true, token: ADMIN_PASSWORD };
  });

  // 管理员总览
  fastify.get('/api/admin/overview', async (req, reply) => {
    if (!checkAdmin(req, reply)) return;
    const users = db.all(`
      SELECT u.id, u.nickname, u.device_id,
             COUNT(g.id) AS total_games,
             COALESCE(MAX(g.score), 0) AS best_score
      FROM users u
      LEFT JOIN games g ON g.user_id = u.id AND g.status = 'finished'
      GROUP BY u.id
      ORDER BY best_score DESC
    `);
    const topMistakes = db.all(`
      SELECT w.en, w.zh, SUM(m.count) AS total_mistakes
      FROM mistakes m
      JOIN words w ON w.id = m.word_id
      GROUP BY m.word_id
      ORDER BY total_mistakes DESC
      LIMIT 20
    `);
    const recentGames = db.all(`
      SELECT g.id, u.nickname, g.score, g.duration, g.memory_mode, g.finished_at
      FROM games g
      LEFT JOIN users u ON u.id = g.user_id
      WHERE g.status = 'finished'
      ORDER BY g.id DESC
      LIMIT 20
    `);
    return { users, topMistakes, recentGames };
  });

  await fastify.listen({ port: PORT, host: '0.0.0.0' });
  console.log(`小学生单词消消乐服务已启动: http://0.0.0.0:${PORT}`);
}

start().catch((err) => {
  console.error(err);
  process.exit(1);
});
