// server/db.js
const fs = require('fs');
const path = require('path');
const initSqlJs = require('sql.js');
const { GRADE_WORDBOOKS } = require('./seed_grades');

const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, 'data');
const DB_PATH = path.join(DATA_DIR, 'wordgame.db');

let db = null;

async function initDb() {
  if (db) return db;
  if (!fs.existsSync(DATA_DIR)) {
    fs.mkdirSync(DATA_DIR, { recursive: true });
  }

  const SQL = await initSqlJs();
  if (fs.existsSync(DB_PATH)) {
    const buffer = fs.readFileSync(DB_PATH);
    db = new SQL.Database(buffer);
  } else {
    db = new SQL.Database();
  }

  db.run(`
    CREATE TABLE IF NOT EXISTS users (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      device_id TEXT UNIQUE,
      nickname TEXT,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP
    );

    CREATE TABLE IF NOT EXISTS wordbooks (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id INTEGER DEFAULT 0,
      name TEXT NOT NULL,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP
    );

    CREATE TABLE IF NOT EXISTS words (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      book_id INTEGER NOT NULL,
      en TEXT NOT NULL,
      zh TEXT NOT NULL,
      phonetic TEXT,
      difficulty INTEGER DEFAULT 1
    );
    CREATE INDEX IF NOT EXISTS idx_words_book ON words(book_id);

    CREATE TABLE IF NOT EXISTS games (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id INTEGER NOT NULL,
      book_id INTEGER,
      word_ids TEXT NOT NULL,
      layout TEXT NOT NULL,
      seed INTEGER NOT NULL,
      memory_mode INTEGER DEFAULT 0,
      status TEXT DEFAULT 'playing',
      score INTEGER DEFAULT 0,
      duration INTEGER DEFAULT 0,
      mistakes TEXT DEFAULT '[]',
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      finished_at DATETIME
    );

    CREATE TABLE IF NOT EXISTS mistakes (
      user_id INTEGER NOT NULL,
      word_id INTEGER NOT NULL,
      count INTEGER DEFAULT 1,
      updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      PRIMARY KEY (user_id, word_id)
    );

    CREATE TABLE IF NOT EXISTS friendships (
      user_id INTEGER NOT NULL,
      friend_id INTEGER NOT NULL,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      PRIMARY KEY (user_id, friend_id)
    );

    CREATE TABLE IF NOT EXISTS duels (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      challenger_id INTEGER NOT NULL,
      opponent_id INTEGER NOT NULL,
      book_id INTEGER NOT NULL,
      word_count INTEGER DEFAULT 8,
      layout TEXT NOT NULL,
      seed INTEGER NOT NULL,
      status TEXT DEFAULT 'pending',
      challenger_score INTEGER,
      challenger_duration INTEGER,
      opponent_score INTEGER,
      opponent_duration INTEGER,
      winner_id INTEGER,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      finished_at DATETIME
    );
  `);

  seedDefaultData();
  save();
  return db;
}

function save() {
  if (!db) return;
  const data = db.export();
  fs.writeFileSync(DB_PATH, Buffer.from(data));
}

function all(sql, params = []) {
  const stmt = db.prepare(sql);
  stmt.bind(params);
  const rows = [];
  while (stmt.step()) {
    rows.push(stmt.getAsObject());
  }
  stmt.free();
  return rows;
}

function get(sql, params = []) {
  const rows = all(sql, params);
  return rows[0] || null;
}

function run(sql, params = [], persist = true) {
  const stmt = db.prepare(sql);
  stmt.bind(params);
  stmt.step();
  stmt.free();
  const row = get('SELECT last_insert_rowid() AS id');
  if (persist) save();
  return { lastInsertRowid: row ? row.id : 0 };
}

function seedDefaultData() {
  for (let idx = 0; idx < GRADE_WORDBOOKS.length; idx++) {
    const book = GRADE_WORDBOOKS[idx];
    const existing = get('SELECT id FROM wordbooks WHERE name = ?', [book.name]);
    let bookId;
    if (existing) {
      bookId = existing.id;
    } else {
      const bookRes = run(
        'INSERT INTO wordbooks (user_id, name) VALUES (?, ?)',
        [0, book.name],
        false
      );
      bookId = bookRes.lastInsertRowid;
    }

    const existingWords = new Set(
      all('SELECT en FROM words WHERE book_id = ?', [bookId]).map((w) => w.en)
    );
    const difficulty = Math.min(3, Math.floor(idx / 2) + 1);

    for (const [en, zh] of book.words) {
      if (existingWords.has(en)) continue;
      run(
        'INSERT INTO words (book_id, en, zh, difficulty) VALUES (?, ?, ?, ?)',
        [bookId, en, zh, difficulty],
        false
      );
      existingWords.add(en);
    }
  }
}

module.exports = { initDb, save, all, get, run };
