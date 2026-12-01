// 렌주 룰 판정 — 흑(1)에게만 금수(3-3, 4-4, 장목)를 적용합니다.
// 흑은 정확히 5목만 승리, 백은 5목 이상이면 승리.
// 흑이 5목을 완성하는 수는 다른 금수 모양이 함께 생겨도 허용됩니다.
const SIZE = 15;
const DIRS = [
  [0, 1],
  [1, 0],
  [1, 1],
  [1, -1],
];
const MAX_DEPTH = 3; // 거짓 삼(열린 4를 만드는 자리가 금수인 경우) 판정용 재귀 한도

function inside(r, c) {
  return r >= 0 && r < SIZE && c >= 0 && c < SIZE;
}

// (r,c)를 지나는 dir 방향 같은 색 연속 개수
function runLen(b, r, c, dr, dc, color) {
  let n = 1;
  for (const s of [1, -1]) {
    let nr = r + dr * s;
    let nc = c + dc * s;
    while (inside(nr, nc) && b[nr][nc] === color) {
      n++;
      nr += dr * s;
      nc += dc * s;
    }
  }
  return n;
}

// (r,c)가 놓인 상태에서, 같은 줄 위 빈칸 중 흑이 두면 (r,c)를 포함한 정확히 5목이 되는 칸들의 오프셋
function fivePoints(b, r, c, dr, dc) {
  const pts = [];
  for (let k = -4; k <= 4; k++) {
    if (!k) continue;
    const pr = r + dr * k;
    const pc = c + dc * k;
    if (!inside(pr, pc) || b[pr][pc]) continue;
    b[pr][pc] = 1;
    if (runLen(b, r, c, dr, dc, 1) === 5) pts.push(k);
    b[pr][pc] = 0;
  }
  return pts;
}

// 이 방향의 4 개수 (열린 4는 1개, 한 줄에 4가 두 개 생기는 모양은 2개)
function fourCount(b, r, c, dr, dc) {
  const pts = fivePoints(b, r, c, dr, dc);
  if (pts.length === 0) return 0;
  if (pts.length === 1) return 1;
  if (pts.length === 2 && Math.abs(pts[0] - pts[1]) === 5) return 1; // _XXXX_ 열린 4
  return 2;
}

function isOpenFour(b, r, c, dr, dc) {
  const pts = fivePoints(b, r, c, dr, dc);
  return pts.length === 2 && Math.abs(pts[0] - pts[1]) === 5;
}

// 이 방향이 열린 3인가: 한 수 더 두어 열린 4를 만들 수 있고, 그 자리가 금수가 아니어야 함
function isOpenThree(b, r, c, dr, dc, depth) {
  for (let k = -4; k <= 4; k++) {
    if (!k) continue;
    const pr = r + dr * k;
    const pc = c + dc * k;
    if (!inside(pr, pc) || b[pr][pc]) continue;
    b[pr][pc] = 1;
    const open = isOpenFour(b, r, c, dr, dc);
    b[pr][pc] = 0;
    if (!open) continue;
    if (depth >= MAX_DEPTH || !forbiddenReason(b, pr, pc, depth + 1)) return true;
  }
  return false;
}

/**
 * 흑이 (r,c)에 두는 것이 금수인지 판정.
 * @returns {string|null} "3-3" | "4-4" | "장목" | null(둘 수 있음)
 */
function forbiddenReason(b, r, c, depth = 0) {
  if (b[r][c]) return null;
  b[r][c] = 1;
  try {
    let overline = false;
    for (const [dr, dc] of DIRS) {
      const n = runLen(b, r, c, dr, dc, 1);
      if (n === 5) return null; // 5목 완성은 항상 허용
      if (n > 5) overline = true;
    }
    if (overline) return "장목";

    let fours = 0;
    let threes = 0;
    for (const [dr, dc] of DIRS) {
      const f = fourCount(b, r, c, dr, dc);
      if (f) fours += f;
      else if (isOpenThree(b, r, c, dr, dc, depth)) threes++;
    }
    if (fours >= 2) return "4-4";
    if (threes >= 2) return "3-3";
    return null;
  } finally {
    b[r][c] = 0;
  }
}

// 승리 판정: 흑은 정확히 5, 백은 5 이상. 승리 줄 좌표 반환
function checkWin(b, r, c, color) {
  for (const [dr, dc] of DIRS) {
    const n = runLen(b, r, c, dr, dc, color);
    if (color === 1 ? n === 5 : n >= 5) {
      const line = [[r, c]];
      for (const s of [1, -1]) {
        let nr = r + dr * s;
        let nc = c + dc * s;
        while (inside(nr, nc) && b[nr][nc] === color) {
          line.push([nr, nc]);
          nr += dr * s;
          nc += dc * s;
        }
      }
      return line;
    }
  }
  return null;
}

module.exports = { forbiddenReason, checkWin };
