// 온라인 오목 서버 — 외부 라이브러리 없이 Node.js만으로 동작합니다.
// 실시간 전달은 SSE(Server-Sent Events), 착수는 POST 요청으로 처리합니다.
const http = require("http");
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");

const PORT = process.env.PORT || 3000;
const SIZE = 15;
const ROOM_TTL_MS = 30 * 60 * 1000; // 아무도 없는 방은 30분 뒤 삭제
// index.html은 public 폴더 안이나 server.js와 같은 위치, 어디에 있어도 됩니다
const INDEX_PATH = [path.join(__dirname, "public", "index.html"), path.join(__dirname, "index.html")].find(
  (p) => fs.existsSync(p)
);
if (!INDEX_PATH) {
  console.error("index.html 파일을 찾을 수 없어요. server.js와 같은 위치에 index.html을 올려주세요.");
  process.exit(1);
}
const INDEX_HTML = fs.readFileSync(INDEX_PATH);

/** rooms: code -> room */
const rooms = new Map();

function newBoard() {
  return Array.from({ length: SIZE }, () => Array(SIZE).fill(0));
}

function createRoom(code) {
  const room = {
    code,
    board: newBoard(),
    players: { 1: null, 2: null }, // 1 = 흑, 2 = 백 → clientId
    names: { 1: "", 2: "" },
    turn: 1,
    winner: 0, // 0 진행중, 1 흑승, 2 백승, 3 무승부
    winLine: null,
    lastMove: null,
    moveCount: 0,
    score: { 1: 0, 2: 0 },
    clients: new Map(), // clientId -> Set<res>
    emptySince: Date.now(),
  };
  rooms.set(code, room);
  return room;
}

function genCode() {
  const chars = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
  let code;
  do {
    code = Array.from({ length: 4 }, () => chars[crypto.randomInt(chars.length)]).join("");
  } while (rooms.has(code));
  return code;
}

function isOnline(room, id) {
  return !!id && room.clients.has(id) && room.clients.get(id).size > 0;
}

function publicState(room) {
  return {
    code: room.code,
    size: SIZE,
    board: room.board,
    turn: room.turn,
    winner: room.winner,
    winLine: room.winLine,
    lastMove: room.lastMove,
    score: room.score,
    seats: {
      1: { taken: !!room.players[1], name: room.names[1], online: isOnline(room, room.players[1]) },
      2: { taken: !!room.players[2], name: room.names[2], online: isOnline(room, room.players[2]) },
    },
    spectators: [...room.clients.keys()].filter(
      (id) => id !== room.players[1] && id !== room.players[2] && isOnline(room, id)
    ).length,
  };
}

function broadcast(room) {
  const state = publicState(room);
  for (const [id, set] of room.clients) {
    const you = room.players[1] === id ? 1 : room.players[2] === id ? 2 : 0;
    const data = `data: ${JSON.stringify({ ...state, you })}\n\n`;
    for (const res of set) res.write(data);
  }
}

const DIRS = [
  [0, 1],
  [1, 0],
  [1, 1],
  [1, -1],
];

function checkWin(board, r, c, color) {
  for (const [dr, dc] of DIRS) {
    const line = [[r, c]];
    for (const sign of [1, -1]) {
      let nr = r + dr * sign;
      let nc = c + dc * sign;
      while (nr >= 0 && nr < SIZE && nc >= 0 && nc < SIZE && board[nr][nc] === color) {
        line.push([nr, nc]);
        nr += dr * sign;
        nc += dc * sign;
      }
    }
    if (line.length >= 5) return line;
  }
  return null;
}

function readBody(req) {
  return new Promise((resolve) => {
    let data = "";
    req.on("data", (chunk) => {
      data += chunk;
      if (data.length > 10000) req.destroy();
    });
    req.on("end", () => {
      try {
        resolve(JSON.parse(data || "{}"));
      } catch {
        resolve({});
      }
    });
  });
}

function json(res, status, obj) {
  res.writeHead(status, { "Content-Type": "application/json; charset=utf-8" });
  res.end(JSON.stringify(obj));
}

function cleanName(name) {
  return String(name || "").trim().slice(0, 12);
}

function validId(id) {
  return typeof id === "string" && /^[a-zA-Z0-9-]{8,64}$/.test(id);
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, "http://localhost");
  const p = url.pathname;

  // 화면
  if (req.method === "GET" && (p === "/" || p === "/index.html")) {
    res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
    return res.end(INDEX_HTML);
  }

  if (req.method === "GET" && p === "/health") return json(res, 200, { ok: true });

  // 방 만들기
  if (req.method === "POST" && p === "/api/create") {
    const room = createRoom(genCode());
    return json(res, 200, { code: room.code });
  }

  // 실시간 상태 구독 (SSE)
  if (req.method === "GET" && p === "/api/events") {
    const code = String(url.searchParams.get("room") || "").toUpperCase();
    const id = url.searchParams.get("id");
    const room = rooms.get(code);
    if (!room) return json(res, 404, { error: "방이 없어요" });
    if (!validId(id)) return json(res, 400, { error: "잘못된 요청" });

    res.writeHead(200, {
      "Content-Type": "text/event-stream",
      "Cache-Control": "no-cache, no-transform",
      Connection: "keep-alive",
      "X-Accel-Buffering": "no",
    });
    res.write(": connected\n\n");

    if (!room.clients.has(id)) room.clients.set(id, new Set());
    room.clients.get(id).add(res);
    broadcast(room);

    const ping = setInterval(() => res.write(": ping\n\n"), 20000);
    req.on("close", () => {
      clearInterval(ping);
      const set = room.clients.get(id);
      if (set) {
        set.delete(res);
        if (set.size === 0) room.clients.delete(id);
      }
      if (room.clients.size === 0) room.emptySince = Date.now();
      broadcast(room);
    });
    return;
  }

  if (req.method === "POST" && p.startsWith("/api/")) {
    const body = await readBody(req);
    const room = rooms.get(String(body.room || "").toUpperCase());
    if (!room) return json(res, 404, { error: "방이 없어요" });
    if (!validId(body.id)) return json(res, 400, { error: "잘못된 요청" });
    const id = body.id;
    const myColor = room.players[1] === id ? 1 : room.players[2] === id ? 2 : 0;

    // 자리 앉기 (흑=1, 백=2). 비어 있거나, 주인이 접속을 끊은 자리면 앉을 수 있음
    if (p === "/api/sit") {
      const color = Number(body.color);
      if (color !== 1 && color !== 2) return json(res, 400, { error: "잘못된 자리" });
      if (myColor) return json(res, 400, { error: "이미 앉아 있어요" });
      const owner = room.players[color];
      if (owner && isOnline(room, owner)) return json(res, 409, { error: "이미 누가 앉아 있어요" });
      room.players[color] = id;
      room.names[color] = cleanName(body.name) || (color === 1 ? "흑" : "백");
      broadcast(room);
      return json(res, 200, { ok: true });
    }

    // 자리에서 일어나기
    if (p === "/api/leave") {
      if (myColor) {
        room.players[myColor] = null;
        room.names[myColor] = "";
        broadcast(room);
      }
      return json(res, 200, { ok: true });
    }

    // 착수
    if (p === "/api/move") {
      const r = Number(body.r);
      const c = Number(body.c);
      if (!myColor) return json(res, 403, { error: "관전 중에는 둘 수 없어요" });
      if (!room.players[1] || !room.players[2]) return json(res, 400, { error: "상대가 아직 없어요" });
      if (room.winner) return json(res, 400, { error: "게임이 끝났어요" });
      if (room.turn !== myColor) return json(res, 400, { error: "상대 차례예요" });
      if (!Number.isInteger(r) || !Number.isInteger(c) || r < 0 || r >= SIZE || c < 0 || c >= SIZE)
        return json(res, 400, { error: "잘못된 위치" });
      if (room.board[r][c]) return json(res, 400, { error: "이미 돌이 있어요" });

      room.board[r][c] = myColor;
      room.lastMove = [r, c];
      room.moveCount++;
      const line = checkWin(room.board, r, c, myColor);
      if (line) {
        room.winner = myColor;
        room.winLine = line;
        room.score[myColor]++;
      } else if (room.moveCount >= SIZE * SIZE) {
        room.winner = 3;
      } else {
        room.turn = myColor === 1 ? 2 : 1;
      }
      broadcast(room);
      return json(res, 200, { ok: true });
    }

    // 새 판 (흑백 교대)
    if (p === "/api/restart") {
      if (!myColor) return json(res, 403, { error: "플레이어만 새 판을 시작할 수 있어요" });
      if (!room.winner) return json(res, 400, { error: "게임이 아직 진행 중이에요" });
      [room.players[1], room.players[2]] = [room.players[2], room.players[1]];
      [room.names[1], room.names[2]] = [room.names[2], room.names[1]];
      [room.score[1], room.score[2]] = [room.score[2], room.score[1]];
      room.board = newBoard();
      room.turn = 1;
      room.winner = 0;
      room.winLine = null;
      room.lastMove = null;
      room.moveCount = 0;
      broadcast(room);
      return json(res, 200, { ok: true });
    }
  }

  json(res, 404, { error: "not found" });
});

// 빈 방 정리
setInterval(() => {
  const now = Date.now();
  for (const [code, room] of rooms) {
    if (room.clients.size === 0 && now - room.emptySince > ROOM_TTL_MS) rooms.delete(code);
  }
}, 60 * 1000);

server.listen(PORT, () => console.log(`오목 서버 실행 중: http://localhost:${PORT}`));
