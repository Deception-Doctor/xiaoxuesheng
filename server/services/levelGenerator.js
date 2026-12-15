// server/services/levelGenerator.js

function shuffle(arr, seed) {
  // Fisher-Yates，带种子便于复盘
  let s = seed || Date.now();
  const rand = () => {
    s = (s * 9301 + 49297) % 233280;
    return s / 233280;
  };
  for (let i = arr.length - 1; i > 0; i--) {
    const j = Math.floor(rand() * (i + 1));
    [arr[i], arr[j]] = [arr[j], arr[i]];
  }
  return arr;
}

function hasAdjacentPair(arr, cols) {
  for (let i = 0; i < arr.length; i++) {
    if (!arr[i]) continue;
    const right = i + 1;
    const down = i + cols;
    if (
      right < arr.length &&
      i % cols !== cols - 1 &&
      arr[right] &&
      arr[i].wordId === arr[right].wordId
    ) {
      return true;
    }
    if (down < arr.length && arr[down] && arr[i].wordId === arr[down].wordId) {
      return true;
    }
  }
  return false;
}

/**
 * @param {Array<{id:number, en:string, zh:string}>} words 今日词汇，建议 4~10 个
 * @param {number} cols 列数，手机竖屏建议 4
 * @param {number} seed 随机种子
 */
function generateLevel(words, cols = 4, seed = Date.now()) {
  const cards = [];
  words.forEach((w) => {
    cards.push({ wordId: w.id, side: 'en', text: w.en });
    cards.push({ wordId: w.id, side: 'zh', text: w.zh });
  });

  const rows = Math.ceil(cards.length / cols);
  const total = rows * cols;

  let layout;
  let attempts = 0;
  do {
    layout = shuffle([...cards], seed + attempts);
    attempts++;
  } while (hasAdjacentPair(layout, cols) && attempts < 50);

  const grid = layout.slice();
  while (grid.length < total) grid.push(null);

  return {
    cols,
    rows,
    cards: grid.map((c, idx) => (c ? { ...c, index: idx } : null)),
  };
}

module.exports = { generateLevel };
