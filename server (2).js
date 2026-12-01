// 온라인 오목 서버 — 외부 라이브러리 없이 Node.js만으로 동작합니다.
// 실시간 전달은 SSE(Server-Sent Events), 착수·채팅 등은 POST 요청으로 처리합니다.
// 기능: 렌주 룰(흑 3-3·4-4·장목 금지), 무르기 요청, 기권, 30초 턴 타이머, 채팅
const http = require("http");
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const { forbiddenReason, checkWin } = require("./renju");

const PORT = process.env.PORT || 3000;
const SIZE = 15;
const TURN_MS = (Number(process.env.TURN_SECONDS) || 30) * 1000; // 한 수당 30초
const ROOM_TTL_MS = 30 * 60 * 1000; // 아무도 없는 방은 30분 뒤 삭제
const CHAT_KEEP = 50;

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

function resetGame(room) {
  room.board = newBoard();
  room.turn = 1;
  room.winner = 0; // 0 진행중, 1 흑승, 2 백승, 3 무승부
  room.winReason = ""; // five | resign | timeout | draw
  room.winLine = null;
  room.history = []; // [[r, c, color], ...]
  room.undoRequest = 0; // 무르기 요청한 색 (0 = 없음)
  stopTimer(room);
}

function createRoom(code) {
  const room = {
    code,
    players: { 1: null, 2: null }, // 1 = 흑, 2 = 백 → clientId
    names: { 1: "", 2: "" },
    score: { 1: 0, 2: 0 },
    chat: [],
    chatSeq: 0,
    lastChatAt: new Map(),
    clients: new Map(), // clientId -> Set<res>
    emptySince: Date.now(),
    deadline: 0,
    timer: null,
  };
  resetGame(room);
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

// ---------- 턴 타이머 ----------
function stopTimer(room) {
  if (room.timer) clearTimeout(room.timer);
  room.timer = null;
  room.deadline = 0;
}

// 두 자리가 다 차 있고 게임이 진행 중이면 현재 차례의 30초를 새로 시작
function restartTimer(room) {
  stopTimer(room);
  if (room.winner || !room.players[1] || !room.players[2]) return;
  room.deadline = Date.now() + TURN_MS;
  room.timer = setTimeout(() => {
    room.timer = null;
    if (room.winner) return;
    endGame(room, room.turn === 1 ? 2 : 1, "timeout");
    broadcast(room);
  }, TURN_MS);
}

function endGame(room, winner, reason, line = null) {
  room.winner = winner;
  room.winReason = reason;
  room.winLine = line;
  room.undoRequest = 0;
  if (winner === 1 || winner === 2) room.score[winner]++;
  stopTimer(room);
}

function publicState(room) {
  const last = room.history[room.history.length - 1];
  return {
    code: room.code,
    size: SIZE,
    board: room.board,
    turn: room.turn,
    winner: room.winner,
    winReason: room.winReason,
    winLine: room.winLine,
    lastMove: last ? [last[0], last[1]] : null,
    lastMover: last ? last[2] : 0,
    score: room.score,
    undoRequest: room.undoRequest,
    timeLeft: room.deadline ? Math.max(0, room.deadline - Date.now()) : null,
    turnMs: TURN_MS,
    chat: room.chat,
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

function gameActive(room) {
  return !room.winner && room.players[1] && room.players[2];
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, "http://localhost");
  const p = url.pathname;

  if (req.method === "GET" && (p === "/" || p === "/index.html")) {
    res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
    return res.end(INDEX_HTML);
  }

  if (req.method === "GET" && p === "/health") return json(res, 200, { ok: true });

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
    const other = myColor === 1 ? 2 : 1;

    // 자리 앉기 (흑=1, 백=2). 비어 있거나, 주인이 접속을 끊은 자리면 앉을 수 있음
    if (p === "/api/sit") {
      const color = Number(body.color);
      if (color !== 1 && color !== 2) return json(res, 400, { error: "잘못된 자리" });
      if (myColor) return json(res, 400, { error: "이미 앉아 있어요" });
      const owner = room.players[color];
      if (owner && isOnline(room, owner)) return json(res, 409, { error: "이미 누가 앉아 있어요" });
      room.players[color] = id;
      room.names[color] = cleanName(body.name) || (color === 1 ? "흑" : "백");
      if (gameActive(room) && !room.deadline) restartTimer(room);
      broadcast(room);
      return json(res, 200, { ok: true });
    }

    // 자리에서 일어나기 (상대가 없으면 타이머 정지)
    if (p === "/api/leave") {
      if (myColor) {
        room.players[myColor] = null;
        room.names[myColor] = "";
        room.undoRequest = 0;
        stopTimer(room);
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

      // 렌주 룰: 흑만 금수 적용
      if (myColor === 1) {
        const reason = forbiddenReason(room.board, r, c);
        if (reason) return json(res, 400, { error: `금수예요 (${reason})` });
      }

      room.board[r][c] = myColor;
      room.history.push([r, c, myColor]);
      room.undoRequest = 0; // 새 수를 두면 대기 중인 무르기 요청은 취소

      const line = checkWin(room.board, r, c, myColor);
      if (line) {
        endGame(room, myColor, "five", line);
      } else if (room.history.length >= SIZE * SIZE) {
        endGame(room, 3, "draw");
      } else {
        room.turn = other;
        restartTimer(room);
      }
      broadcast(room);
      return json(res, 200, { ok: true });
    }

    // 무르기 요청: 방금 수를 둔 사람이 상대에게 요청
    if (p === "/api/undo-request") {
      if (!myColor) return json(res, 403, { error: "플레이어만 요청할 수 있어요" });
      if (!gameActive(room)) return json(res, 400, { error: "지금은 무를 수 없어요" });
      const last = room.history[room.history.length - 1];
      if (!last || last[2] !== myColor) return json(res, 400, { error: "내가 방금 둔 수만 무를 수 있어요" });
      if (room.undoRequest) return json(res, 400, { error: "이미 요청 중이에요" });
      room.undoRequest = myColor;
      broadcast(room);
      return json(res, 200, { ok: true });
    }

    // 무르기 응답: 상대가 수락/거절
    if (p === "/api/undo-answer") {
      if (!myColor || room.undoRequest !== other) return json(res, 400, { error: "응답할 요청이 없어요" });
      const accept = !!body.accept;
      room.undoRequest = 0;
      if (accept && gameActive(room)) {
        const last = room.history.pop();
        if (last) {
          room.board[last[0]][last[1]] = 0;
          room.turn = last[2];
          restartTimer(room);
        }
      }
      broadcast(room);
      return json(res, 200, { ok: true, accepted: accept });
    }

    // 기권
    if (p === "/api/resign") {
      if (!myColor) return json(res, 403, { error: "플레이어만 기권할 수 있어요" });
      if (!gameActive(room)) return json(res, 400, { error: "진행 중인 게임이 없어요" });
      endGame(room, other, "resign");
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
      resetGame(room);
      restartTimer(room);
      broadcast(room);
      return json(res, 200, { ok: true });
    }

    // 채팅 (플레이어·관전자 모두)
    if (p === "/api/chat") {
      const text = String(body.text || "").trim().slice(0, 200);
      if (!text) return json(res, 400, { error: "내용을 입력하세요" });
      const now = Date.now();
      if (now - (room.lastChatAt.get(id) || 0) < 400) return json(res, 429, { error: "너무 빨라요" });
      room.lastChatAt.set(id, now);
      const name = myColor ? room.names[myColor] : cleanName(body.name) || "관전자";
      room.chat.push({ n: ++room.chatSeq, name, color: myColor, text, at: now });
      if (room.chat.length > CHAT_KEEP) room.chat.shift();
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
    if (room.clients.size === 0 && now - room.emptySince > ROOM_TTL_MS) {
      stopTimer(room);
      rooms.delete(code);
    }
  }
}, 60 * 1000);

server.listen(PORT, () => console.log(`오목 서버 실행 중: http://localhost:${PORT}`));
