/**
 * Zero-dependency Node 22 RFC 6455 WebSocket Private Friend Room Server for MAZEREL.
 * Uses only built-in `node:http` and `node:crypto`.
 */

import http from "node:http";
import crypto from "node:crypto";

const WS_MAGIC_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";
const ROOM_CODE_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789"; // Excludes O, 0, I, 1
const ROOM_CODE_LENGTH = 6;
const MAX_PAYLOAD_BYTES = 2 * 1024 * 1024; // 2 MiB
const MAX_CUSTOM_BOARD_BYTES = 256 * 1024; // 256 KiB
const MAX_ACTION_LOG_ENTRIES = 2000;
const EMPTY_ROOM_TTL_MS = 30 * 60 * 1000; // 30 minutes
const VALID_MODES = new Set(["duel", "center_2p", "center_4p", "hex"]);

const OPCODE_CONT = 0x0;
const OPCODE_TEXT = 0x1;
const OPCODE_BINARY = 0x2;
const OPCODE_CLOSE = 0x8;
const OPCODE_PING = 0x9;
const OPCODE_PONG = 0xa;

const CORS_HEADERS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type",
};

function defaultSettings() {
  return {
    preset_id: "standard",
    board_id: "standard_9x9",
    custom_board_json: null,
    wall_stock: 10,
    start_energy: 0,
    max_energy: 6,
    grant_turns: [],
    first_seat: 0,
    allow_relocate: false,
    mode: "duel",
    max_players: 2,
  };
}

function sanitizeDisplayName(raw, fallback) {
  if (typeof raw !== "string") return fallback;
  const cleaned = raw.replace(/[\x00-\x1f\x7f]/g, "").trim().slice(0, 32);
  return cleaned.length > 0 ? cleaned : fallback;
}

function generateRoomCode(existingRooms) {
  for (let attempt = 0; attempt < 128; attempt += 1) {
    const bytes = crypto.randomBytes(ROOM_CODE_LENGTH);
    let code = "";
    for (let i = 0; i < ROOM_CODE_LENGTH; i += 1) {
      code += ROOM_CODE_ALPHABET[bytes[i] % ROOM_CODE_ALPHABET.length];
    }
    if (!existingRooms.has(code)) return code;
  }
  throw new Error("Failed to allocate unique room code");
}

function generateToken() {
  return crypto.randomBytes(24).toString("base64url");
}

function generateMatchSeed() {
  return crypto.randomBytes(4).readUInt32BE(0);
}

function safeTokenEquals(a, b) {
  if (typeof a !== "string" || typeof b !== "string") return false;
  const bufA = Buffer.from(a, "utf8");
  const bufB = Buffer.from(b, "utf8");
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

function isPlainObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isBoundedInt(value, min, max) {
  return typeof value === "number" && Number.isInteger(value) && value >= min && value <= max;
}

function validateAndMergeSettings(base, patch, occupiedSeats = []) {
  if (!isPlainObject(patch)) {
    return { ok: false, error: "settings must be a JSON object" };
  }

  const next = {
    ...base,
    grant_turns: Array.isArray(base.grant_turns) ? [...base.grant_turns] : [],
  };

  if ("preset_id" in patch) {
    if (typeof patch.preset_id !== "string" || patch.preset_id.trim().length === 0 || patch.preset_id.length > 64) {
      return { ok: false, error: "preset_id must be a non-empty string (<= 64 chars)" };
    }
    next.preset_id = patch.preset_id.trim();
  }

  if ("board_id" in patch) {
    if (typeof patch.board_id !== "string" || patch.board_id.trim().length === 0 || patch.board_id.length > 64) {
      return { ok: false, error: "board_id must be a non-empty string (<= 64 chars)" };
    }
    next.board_id = patch.board_id.trim();
  }

  if ("custom_board_json" in patch) {
    const val = patch.custom_board_json;
    if (val === null || val === "") {
      next.custom_board_json = null;
    } else if (typeof val === "string") {
      if (Buffer.byteLength(val, "utf8") > MAX_CUSTOM_BOARD_BYTES) {
        return { ok: false, error: "custom_board_json exceeds 256 KiB limit" };
      }
      try {
        const parsed = JSON.parse(val);
        if (!isPlainObject(parsed) && !Array.isArray(parsed)) {
          return { ok: false, error: "custom_board_json must decode to an object or array" };
        }
      } catch {
        return { ok: false, error: "custom_board_json must be valid JSON" };
      }
      next.custom_board_json = val;
    } else if (isPlainObject(val)) {
      const encoded = JSON.stringify(val);
      if (Buffer.byteLength(encoded, "utf8") > MAX_CUSTOM_BOARD_BYTES) {
        return { ok: false, error: "custom_board_json exceeds 256 KiB limit" };
      }
      next.custom_board_json = val;
    } else {
      return { ok: false, error: "custom_board_json must be null, a JSON string, or an object" };
    }
  }

  if ("wall_stock" in patch) {
    if (!isBoundedInt(patch.wall_stock, 0, 50)) {
      return { ok: false, error: "wall_stock must be an integer between 0 and 50" };
    }
    next.wall_stock = patch.wall_stock;
  }

  if ("start_energy" in patch) {
    if (!isBoundedInt(patch.start_energy, 0, 100)) {
      return { ok: false, error: "start_energy must be an integer between 0 and 100" };
    }
    next.start_energy = patch.start_energy;
  }

  if ("max_energy" in patch) {
    if (!isBoundedInt(patch.max_energy, 0, 100)) {
      return { ok: false, error: "max_energy must be an integer between 0 and 100" };
    }
    next.max_energy = patch.max_energy;
  }

  if (next.max_energy < next.start_energy) {
    return { ok: false, error: "max_energy must be >= start_energy" };
  }

  if ("grant_turns" in patch) {
    if (!Array.isArray(patch.grant_turns) || patch.grant_turns.length > 64) {
      return { ok: false, error: "grant_turns must be an array of at most 64 integers" };
    }
    const turns = [];
    for (const item of patch.grant_turns) {
      if (!isBoundedInt(item, 0, 1000)) {
        return { ok: false, error: "grant_turns entries must be integers between 0 and 1000" };
      }
      turns.push(item);
    }
    next.grant_turns = turns;
  }

  if ("allow_relocate" in patch) {
    if (typeof patch.allow_relocate !== "boolean") {
      return { ok: false, error: "allow_relocate must be a boolean" };
    }
    next.allow_relocate = patch.allow_relocate;
  }

  if ("mode" in patch) {
    if (typeof patch.mode !== "string" || !VALID_MODES.has(patch.mode)) {
      return { ok: false, error: "mode must be one of: duel, center_2p, center_4p, hex" };
    }
    next.mode = patch.mode;
  }

  if ("max_players" in patch) {
    if (!isBoundedInt(patch.max_players, 2, 4)) {
      return { ok: false, error: "max_players must be an integer between 2 and 4" };
    }
    const highestOccupied = occupiedSeats.length > 0 ? Math.max(...occupiedSeats) : -1;
    if (patch.max_players <= highestOccupied) {
      return { ok: false, error: "max_players cannot be smaller than occupied seats" };
    }
    next.max_players = patch.max_players;
  }

  if ("first_seat" in patch) {
    if (!isBoundedInt(patch.first_seat, 0, next.max_players - 1)) {
      return { ok: false, error: `first_seat must be an integer between 0 and ${next.max_players - 1}` };
    }
    next.first_seat = patch.first_seat;
  } else if (next.first_seat >= next.max_players) {
    next.first_seat = 0;
  }

  return { ok: true, settings: next };
}

/**
 * Encodes an unmasked RFC 6455 frame from server to client.
 */
function encodeWsFrame(opcode, payloadBuffer) {
  const payload = Buffer.isBuffer(payloadBuffer) ? payloadBuffer : Buffer.from(payloadBuffer);
  const len = payload.length;
  let header;

  if (len <= 125) {
    header = Buffer.allocUnsafe(2);
    header[0] = 0x80 | (opcode & 0x0f);
    header[1] = len;
  } else if (len <= 0xffff) {
    header = Buffer.allocUnsafe(4);
    header[0] = 0x80 | (opcode & 0x0f);
    header[1] = 126;
    header.writeUInt16BE(len, 2);
  } else {
    header = Buffer.allocUnsafe(10);
    header[0] = 0x80 | (opcode & 0x0f);
    header[1] = 127;
    header.writeBigUInt64BE(BigInt(len), 2);
  }

  return Buffer.concat([header, payload]);
}

function encodeClosePayload(code, reason = "") {
  const reasonBuf = Buffer.from(reason, "utf8").subarray(0, 123);
  const buf = Buffer.allocUnsafe(2 + reasonBuf.length);
  buf.writeUInt16BE(code, 0);
  reasonBuf.copy(buf, 2);
  return buf;
}

class WsClient {
  constructor(socket, { onMessage, onClose }) {
    this.socket = socket;
    this.onMessage = onMessage;
    this.onClose = onClose;
    this.buffer = Buffer.alloc(0);
    this.closed = false;
    this.closeSent = false;
    this.fragOpcode = null;
    this.fragChunks = [];
    this.fragBytes = 0;
    this.roomCode = null;
    this.seat = -1;
    this.rankedPlayerId = null;

    socket.on("data", (chunk) => this._handleData(chunk));
    socket.on("close", () => this._finishClose());
    socket.on("error", () => this._finishClose());
    socket.on("end", () => this._finishClose());
  }

  sendJson(obj) {
    if (this.closed || this.closeSent || this.socket.destroyed) return false;
    try {
      const payload = Buffer.from(JSON.stringify(obj), "utf8");
      this.socket.write(encodeWsFrame(OPCODE_TEXT, payload));
      return true;
    } catch {
      return false;
    }
  }

  sendError(code, message) {
    return this.sendJson({ type: "error", code, message });
  }

  sendPong(payload) {
    if (this.closed || this.closeSent || this.socket.destroyed) return;
    try {
      this.socket.write(encodeWsFrame(OPCODE_PONG, payload));
    } catch {
      // Ignore write errors on closing sockets.
    }
  }

  close(code = 1000, reason = "") {
    if (this.closed || this.socket.destroyed) {
      this._finishClose();
      return;
    }
    if (!this.closeSent) {
      this.closeSent = true;
      try {
        this.socket.write(encodeWsFrame(OPCODE_CLOSE, encodeClosePayload(code, reason)));
        this.socket.end();
      } catch {
        this.socket.destroy();
      }
    }
  }

  _finishClose() {
    if (this.closed) return;
    this.closed = true;
    this.buffer = Buffer.alloc(0);
    this.fragChunks = [];
    this.fragBytes = 0;
    if (typeof this.onClose === "function") {
      this.onClose(this);
    }
  }

  _handleData(chunk) {
    if (this.closed) return;
    this.buffer = this.buffer.length === 0 ? chunk : Buffer.concat([this.buffer, chunk]);

    while (!this.closed && this.buffer.length >= 2) {
      const b0 = this.buffer[0];
      const b1 = this.buffer[1];
      const fin = (b0 & 0x80) !== 0;
      const rsv = b0 & 0x70;
      const opcode = b0 & 0x0f;
      const masked = (b1 & 0x80) !== 0;
      let payloadLen = b1 & 0x7f;
      let offset = 2;

      if (rsv !== 0) {
        this.close(1002, "Unsupported RSV bits");
        return;
      }

      // Per RFC 6455, all client-to-server frames must be masked.
      if (!masked) {
        this.close(1002, "Client frames must be masked");
        return;
      }

      if (payloadLen === 126) {
        if (this.buffer.length < 4) return;
        payloadLen = this.buffer.readUInt16BE(2);
        offset = 4;
      } else if (payloadLen === 127) {
        if (this.buffer.length < 10) return;
        const bigLen = this.buffer.readBigUInt64BE(2);
        if (bigLen > BigInt(MAX_PAYLOAD_BYTES)) {
          this.close(1009, "Payload too large");
          return;
        }
        payloadLen = Number(bigLen);
        offset = 10;
      }

      if (payloadLen > MAX_PAYLOAD_BYTES) {
        this.close(1009, "Payload too large");
        return;
      }

      const isControl = (opcode & 0x08) !== 0;
      if (isControl && (!fin || payloadLen > 125)) {
        this.close(1002, "Invalid control frame");
        return;
      }

      const frameSize = offset + 4 + payloadLen;
      if (this.buffer.length < frameSize) return;

      const maskKey = this.buffer.subarray(offset, offset + 4);
      const maskedData = this.buffer.subarray(offset + 4, frameSize);
      const payload = Buffer.allocUnsafe(payloadLen);
      for (let i = 0; i < payloadLen; i += 1) {
        payload[i] = maskedData[i] ^ maskKey[i & 3];
      }

      this.buffer = this.buffer.subarray(frameSize);
      this._handleFrame(fin, opcode, payload);
    }
  }

  _handleFrame(fin, opcode, payload) {
    if (opcode === OPCODE_PING) {
      this.sendPong(payload);
      return;
    }
    if (opcode === OPCODE_PONG) {
      return;
    }
    if (opcode === OPCODE_CLOSE) {
      if (!this.closeSent) {
        this.closeSent = true;
        try {
          const code = payload.length >= 2 ? payload.readUInt16BE(0) : 1000;
          this.socket.write(encodeWsFrame(OPCODE_CLOSE, encodeClosePayload(code)));
          this.socket.end();
        } catch {
          this.socket.destroy();
        }
      }
      this._finishClose();
      return;
    }

    if (opcode === OPCODE_TEXT || opcode === OPCODE_BINARY) {
      if (this.fragOpcode !== null) {
        this.close(1002, "Unexpected new data frame during fragmentation");
        return;
      }
      if (fin) {
        if (opcode === OPCODE_BINARY) {
          this.sendError("unsupported_frame", "Binary frames are not supported; send JSON text");
          return;
        }
        this._dispatchText(payload.toString("utf8"));
      } else {
        this.fragOpcode = opcode;
        this.fragChunks = [payload];
        this.fragBytes = payload.length;
      }
      return;
    }

    if (opcode === OPCODE_CONT) {
      if (this.fragOpcode === null) {
        this.close(1002, "Unexpected continuation frame");
        return;
      }
      this.fragBytes += payload.length;
      if (this.fragBytes > MAX_PAYLOAD_BYTES) {
        this.close(1009, "Fragmented message too large");
        return;
      }
      this.fragChunks.push(payload);
      if (fin) {
        const op = this.fragOpcode;
        const full = Buffer.concat(this.fragChunks);
        this.fragOpcode = null;
        this.fragChunks = [];
        this.fragBytes = 0;
        if (op === OPCODE_BINARY) {
          this.sendError("unsupported_frame", "Binary frames are not supported; send JSON text");
          return;
        }
        this._dispatchText(full.toString("utf8"));
      }
      return;
    }

    this.close(1002, `Unknown opcode ${opcode}`);
  }

  _dispatchText(text) {
    if (typeof this.onMessage === "function") {
      this.onMessage(this, text);
    }
  }
}

export function createRoomServer(options = {}) {
  const host = options.host ?? process.env.HOST ?? "127.0.0.1";
  const port = Number(options.port ?? process.env.PORT ?? 8787);
  const emptyRoomTtlMs = options.emptyRoomTtlMs ?? EMPTY_ROOM_TTL_MS;

  const rooms = new Map(); // room_code -> room
  const clients = new Set(); // WsClient
  const rankedQueue = new Map(); // player_id -> { id, display_name, elo, mode, joined_at, client }

  function buildRoomState(room) {
    const members = [...room.members.values()]
      .sort((a, b) => a.seat - b.seat)
      .map((m) => ({
        seat: m.seat,
        display_name: m.display_name,
        connected: Boolean(m.client && !m.client.closed),
        ready: m.ready,
        is_host: m.seat === room.host_seat,
      }));

    return {
      type: "room_state",
      room_code: room.code,
      phase: room.phase,
      host_seat: room.host_seat,
      settings: {
        ...room.settings,
        grant_turns: [...room.settings.grant_turns],
      },
      match_seed: room.match_seed,
      match_number: room.match_number,
      first_seat: room.first_seat,
      current_turn_seat: room.current_turn_seat,
      sequence: room.sequence,
      max_players: room.settings.max_players,
      members,
      created_at: room.created_at,
    };
  }

  function broadcastToRoom(room, payload) {
    for (const member of room.members.values()) {
      if (member.client && !member.client.closed) {
        member.client.sendJson(payload);
      }
    }
  }

  function detachClientFromRoom(client) {
    if (!client.roomCode) return;
    const room = rooms.get(client.roomCode);
    const seat = client.seat;
    client.roomCode = null;
    client.seat = -1;
    if (!room) return;
    const member = room.members.get(seat);
    if (member && member.client === client) {
      member.client = null;
      room.last_activity_at = Date.now();
      broadcastToRoom(room, buildRoomState(room));
    }
  }

  function cleanupClientRankedQueue(client) {
    if (client.rankedPlayerId && rankedQueue.has(client.rankedPlayerId)) {
      const entry = rankedQueue.get(client.rankedPlayerId);
      if (entry.client === client) {
        rankedQueue.delete(client.rankedPlayerId);
      }
    }
    client.rankedPlayerId = null;
  }

  function sortedOccupiedSeats(room) {
    return [...room.members.keys()].sort((a, b) => a - b);
  }

  function nextOccupiedSeat(room, currentSeat) {
    const seats = sortedOccupiedSeats(room);
    if (seats.length === 0) return 0;
    const idx = seats.indexOf(currentSeat);
    if (idx === -1) return seats[0];
    return seats[(idx + 1) % seats.length];
  }

  function authenticateMember(client, msg, { requireHost = false } = {}) {
    const rawCode = typeof msg.room_code === "string" ? msg.room_code : client.roomCode;
    const code = typeof rawCode === "string" ? rawCode.trim().toUpperCase() : "";
    const room = rooms.get(code);
    if (!room) {
      client.sendError("room_not_found", "Room not found");
      return null;
    }

    const token = typeof msg.token === "string"
      ? msg.token
      : typeof msg.reconnect_token === "string"
        ? msg.reconnect_token
        : "";
    if (!token) {
      client.sendError("missing_token", "Missing member token");
      return null;
    }

    let matched = null;
    for (const member of room.members.values()) {
      if (safeTokenEquals(member.token, token)) {
        matched = member;
        break;
      }
    }

    if (!matched) {
      client.sendError("invalid_token", "Invalid member token");
      return null;
    }

    if (requireHost && matched.seat !== room.host_seat) {
      client.sendError("not_host", "Only the room host can perform this action");
      return null;
    }

    room.last_activity_at = Date.now();
    return { room, member: matched };
  }

  function handleCreateRoom(client, msg) {
    detachClientFromRoom(client);

    const base = defaultSettings();
    let settings = base;
    if (msg.settings !== undefined) {
      const check = validateAndMergeSettings(base, msg.settings, [0]);
      if (!check.ok) {
        client.sendError("invalid_settings", check.error);
        return;
      }
      settings = check.settings;
    }

    const roomCode = generateRoomCode(rooms);
    const token = generateToken();
    const displayName = sanitizeDisplayName(msg.display_name, "Host");
    const now = Date.now();

    const room = {
      code: roomCode,
      phase: "lobby",
      host_seat: 0,
      settings,
      match_seed: null,
      match_number: 0,
      first_seat: settings.first_seat,
      current_turn_seat: settings.first_seat,
      sequence: 0,
      action_log: [],
      members: new Map(),
      created_at: now,
      last_activity_at: now,
    };

    room.members.set(0, {
      seat: 0,
      display_name: displayName,
      token,
      ready: false,
      client,
    });

    rooms.set(roomCode, room);
    client.roomCode = roomCode;
    client.seat = 0;

    const roomState = buildRoomState(room);
    client.sendJson({
      type: "room_created",
      room_code: roomCode,
      seat: 0,
      token,
      reconnect_token: token,
      is_host: true,
      settings: roomState.settings,
      room_state: roomState,
    });
  }

  function handleJoinRoom(client, msg) {
    const code = typeof msg.room_code === "string" ? msg.room_code.trim().toUpperCase() : "";
    if (!code) {
      client.sendError("invalid_room_code", "room_code is required");
      return;
    }

    const room = rooms.get(code);
    if (!room) {
      client.sendError("room_not_found", `Room ${code} was not found`);
      return;
    }

    const reconnectToken = typeof msg.reconnect_token === "string" && msg.reconnect_token.length > 0
      ? msg.reconnect_token
      : typeof msg.token === "string" && msg.token.length > 0
        ? msg.token
        : "";

    if (reconnectToken) {
      let existing = null;
      for (const member of room.members.values()) {
        if (safeTokenEquals(member.token, reconnectToken)) {
          existing = member;
          break;
        }
      }
      if (!existing) {
        client.sendError("invalid_token", "Reconnect token does not match any seat in this room");
        return;
      }

      if (existing.client && existing.client !== client) {
        const old = existing.client;
        old.roomCode = null;
        old.seat = -1;
        old.close(4001, "Replaced by reconnected session");
      }

      detachClientFromRoom(client);
      existing.client = client;
      if (typeof msg.display_name === "string" && msg.display_name.trim().length > 0) {
        existing.display_name = sanitizeDisplayName(msg.display_name, existing.display_name);
      }
      client.roomCode = code;
      client.seat = existing.seat;
      room.last_activity_at = Date.now();

      const roomState = buildRoomState(room);
      client.sendJson({
        type: "room_joined",
        room_code: code,
        seat: existing.seat,
        token: existing.token,
        reconnect_token: existing.token,
        is_host: existing.seat === room.host_seat,
        reconnected: true,
        phase: room.phase,
        settings: roomState.settings,
        match_seed: room.match_seed,
        match_number: room.match_number,
        first_seat: room.first_seat,
        current_turn_seat: room.current_turn_seat,
        sequence: room.sequence,
        action_log: room.action_log,
        room_state: roomState,
      });
      broadcastToRoom(room, roomState);
      return;
    }

    if (room.phase !== "lobby") {
      client.sendError("match_in_progress", "Cannot join as a new player after the match has started");
      return;
    }

    let openSeat = -1;
    for (let s = 0; s < room.settings.max_players; s += 1) {
      if (!room.members.has(s)) {
        openSeat = s;
        break;
      }
    }
    if (openSeat === -1) {
      client.sendError("room_full", "Room is full");
      return;
    }

    detachClientFromRoom(client);
    const token = generateToken();
    const displayName = sanitizeDisplayName(msg.display_name, `Player ${openSeat + 1}`);
    room.members.set(openSeat, {
      seat: openSeat,
      display_name: displayName,
      token,
      ready: false,
      client,
    });
    client.roomCode = code;
    client.seat = openSeat;
    room.last_activity_at = Date.now();

    const roomState = buildRoomState(room);
    client.sendJson({
      type: "room_joined",
      room_code: code,
      seat: openSeat,
      token,
      reconnect_token: token,
      is_host: openSeat === room.host_seat,
      reconnected: false,
      phase: room.phase,
      settings: roomState.settings,
      room_state: roomState,
    });
    broadcastToRoom(room, roomState);
  }

  function handleUpdateSettings(client, msg) {
    const auth = authenticateMember(client, msg, { requireHost: true });
    if (!auth) return;
    const { room } = auth;

    if (room.phase !== "lobby") {
      client.sendError("settings_locked", "Settings cannot be changed after the match has started");
      return;
    }

    const check = validateAndMergeSettings(room.settings, msg.settings, sortedOccupiedSeats(room));
    if (!check.ok) {
      client.sendError("invalid_settings", check.error);
      return;
    }

    room.settings = check.settings;
    room.first_seat = check.settings.first_seat;
    broadcastToRoom(room, buildRoomState(room));
  }

  function handleSetReady(client, msg) {
    const auth = authenticateMember(client, msg);
    if (!auth) return;
    const { room, member } = auth;
    member.ready = Boolean(msg.ready);
    broadcastToRoom(room, buildRoomState(room));
  }

  function handleStartMatch(client, msg) {
    const auth = authenticateMember(client, msg, { requireHost: true });
    if (!auth) return;
    const { room } = auth;

    if (room.phase !== "lobby") {
      client.sendError("already_started", "Match has already started; use request_rematch for a new game");
      return;
    }

    const seats = sortedOccupiedSeats(room);
    if (seats.length < 2) {
      client.sendError("not_enough_players", "At least 2 players are required to start a match");
      return;
    }

    const seed = generateMatchSeed();
    const starter = seats.includes(room.settings.first_seat) ? room.settings.first_seat : seats[0];
    room.phase = "playing";
    room.match_seed = seed;
    room.match_number = 1;
    room.first_seat = starter;
    room.current_turn_seat = starter;
    room.sequence = 0;
    room.action_log = [];

    const roomState = buildRoomState(room);
    broadcastToRoom(room, {
      type: "match_started",
      room_code: room.code,
      match_seed: seed,
      match_number: room.match_number,
      first_seat: starter,
      current_turn_seat: starter,
      sequence: 0,
      revision: 0,
      is_rematch: false,
      settings: roomState.settings,
      room_state: roomState,
    });
  }

  function handleSubmitAction(client, msg) {
    const auth = authenticateMember(client, msg);
    if (!auth) return;
    const { room, member } = auth;

    if (room.phase !== "playing") {
      client.sendError("match_not_started", "Match has not started yet");
      return;
    }

    if (!isPlainObject(msg.action)) {
      client.sendError("invalid_action", "action must be a JSON object");
      return;
    }

    if (member.seat !== room.current_turn_seat) {
      client.sendError("not_your_turn", `Expected seat ${room.current_turn_seat}, got seat ${member.seat}`);
      return;
    }

    room.sequence += 1;
    const advanceTurn = msg.action.end_turn !== false;
    const nextSeat = advanceTurn ? nextOccupiedSeat(room, member.seat) : member.seat;
    room.current_turn_seat = nextSeat;

    const revision = Number.isInteger(msg.revision) ? msg.revision : room.sequence;
    const stateHash = typeof msg.state_hash === "string" ? msg.state_hash.slice(0, 128) : "";
    const timestamp = Date.now();

    const committed = {
      type: "action_committed",
      room_code: room.code,
      sequence: room.sequence,
      revision,
      seat: member.seat,
      current_turn_seat: nextSeat,
      next_turn_seat: nextSeat,
      state_hash: stateHash,
      action: msg.action,
      timestamp,
    };

    room.action_log.push({
      sequence: room.sequence,
      revision,
      seat: member.seat,
      state_hash: stateHash,
      action: msg.action,
      timestamp,
    });
    if (room.action_log.length > MAX_ACTION_LOG_ENTRIES) {
      room.action_log.shift();
    }

    broadcastToRoom(room, committed);
  }

  function handleRequestRematch(client, msg) {
    const auth = authenticateMember(client, msg);
    if (!auth) return;
    const { room } = auth;

    if (room.phase !== "playing") {
      client.sendError("match_not_started", "Cannot rematch before a match has started");
      return;
    }

    const starter = nextOccupiedSeat(room, room.first_seat);
    const seed = generateMatchSeed();
    room.match_seed = seed;
    room.match_number += 1;
    room.first_seat = starter;
    room.current_turn_seat = starter;
    room.sequence = 0;
    room.action_log = [];

    const roomState = buildRoomState(room);
    broadcastToRoom(room, {
      type: "match_started",
      room_code: room.code,
      match_seed: seed,
      match_number: room.match_number,
      first_seat: starter,
      current_turn_seat: starter,
      sequence: 0,
      revision: 0,
      is_rematch: true,
      settings: roomState.settings,
      room_state: roomState,
    });
  }

  function handleRankedQueueJoin(client, msg) {
    const rawId = typeof msg.id === "string" ? msg.id : typeof msg.player_id === "string" ? msg.player_id : "";
    const id = rawId.trim().slice(0, 64) || `anon_${generateToken().slice(0, 12)}`;
    const eloRaw = typeof msg.elo === "number" && Number.isFinite(msg.elo) ? Math.round(msg.elo) : 1200;
    const elo = Math.max(100, Math.min(4000, eloRaw));
    const mode = typeof msg.mode === "string" && VALID_MODES.has(msg.mode) ? msg.mode : "duel";
    const displayName = sanitizeDisplayName(msg.display_name, id);

    // Replace previous queue entry for this client if switching IDs.
    if (client.rankedPlayerId && client.rankedPlayerId !== id) {
      cleanupClientRankedQueue(client);
    }

    rankedQueue.set(id, {
      id,
      display_name: displayName,
      elo,
      mode,
      joined_at: Date.now(),
      client,
    });
    client.rankedPlayerId = id;

    const keys = [...rankedQueue.keys()];
    client.sendJson({
      type: "ranked_queue_status",
      status: "queued",
      id,
      elo,
      mode,
      queue_size: rankedQueue.size,
      position: keys.indexOf(id) + 1,
      stub: true,
    });
  }

  function handleRankedQueueLeave(client, msg) {
    const rawId = typeof msg.id === "string" ? msg.id : typeof msg.player_id === "string" ? msg.player_id : client.rankedPlayerId;
    const id = typeof rawId === "string" ? rawId.trim() : "";
    const removed = id.length > 0 ? rankedQueue.delete(id) : false;
    if (client.rankedPlayerId === id) {
      client.rankedPlayerId = null;
    }

    client.sendJson({
      type: "ranked_queue_status",
      status: "left",
      id,
      removed,
      queue_size: rankedQueue.size,
      stub: true,
    });
  }

  function handleMessage(client, rawText) {
    let msg;
    try {
      msg = JSON.parse(rawText);
    } catch {
      client.sendError("invalid_json", "Message must be valid JSON");
      return;
    }

    if (!isPlainObject(msg) || typeof msg.type !== "string") {
      client.sendError("invalid_message", "Message must be a JSON object with a string 'type'");
      return;
    }

    switch (msg.type) {
      case "create_room":
        handleCreateRoom(client, msg);
        break;
      case "join_room":
        handleJoinRoom(client, msg);
        break;
      case "update_settings":
        handleUpdateSettings(client, msg);
        break;
      case "set_ready":
        handleSetReady(client, msg);
        break;
      case "start_match":
        handleStartMatch(client, msg);
        break;
      case "submit_action":
        handleSubmitAction(client, msg);
        break;
      case "request_rematch":
        handleRequestRematch(client, msg);
        break;
      case "ranked_queue_join":
        handleRankedQueueJoin(client, msg);
        break;
      case "ranked_queue_leave":
        handleRankedQueueLeave(client, msg);
        break;
      case "ping":
        client.sendJson({ type: "pong", ts: Date.now() });
        break;
      default:
        client.sendError("unknown_type", `Unknown message type: ${msg.type}`);
        break;
    }
  }

  function pruneAbandonedRooms() {
    const cutoff = Date.now() - emptyRoomTtlMs;
    for (const [code, room] of rooms.entries()) {
      const anyConnected = [...room.members.values()].some((m) => m.client && !m.client.closed);
      if (!anyConnected && room.last_activity_at < cutoff) {
        rooms.delete(code);
      }
    }
  }

  const pruneTimer = setInterval(pruneAbandonedRooms, 60_000);
  if (typeof pruneTimer.unref === "function") pruneTimer.unref();

  const server = http.createServer((req, res) => {
    const urlPath = (req.url || "/").split("?")[0];

    if (req.method === "OPTIONS") {
      res.writeHead(204, CORS_HEADERS);
      res.end();
      return;
    }

    if (req.method === "GET" && urlPath === "/health") {
      const body = JSON.stringify({
        ok: true,
        rooms: rooms.size,
        ranked_queue: rankedQueue.size,
      });
      res.writeHead(200, {
        ...CORS_HEADERS,
        "Content-Type": "application/json; charset=utf-8",
        "Cache-Control": "no-store",
      });
      res.end(body);
      return;
    }

    res.writeHead(404, {
      ...CORS_HEADERS,
      "Content-Type": "application/json; charset=utf-8",
    });
    res.end(JSON.stringify({ ok: false, error: "not_found" }));
  });

  server.on("upgrade", (req, socket, head) => {
    const upgrade = String(req.headers.upgrade || "").toLowerCase();
    const key = req.headers["sec-websocket-key"];
    const version = String(req.headers["sec-websocket-version"] || "");

    if (upgrade !== "websocket" || typeof key !== "string" || version !== "13") {
      socket.write("HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n");
      socket.destroy();
      return;
    }

    const accept = crypto
      .createHash("sha1")
      .update(key + WS_MAGIC_GUID)
      .digest("base64");

    const responseHeaders = [
      "HTTP/1.1 101 Switching Protocols",
      "Upgrade: websocket",
      "Connection: Upgrade",
      `Sec-WebSocket-Accept: ${accept}`,
      "",
      "",
    ].join("\r\n");

    socket.setNoDelay(true);
    socket.write(responseHeaders);

    const client = new WsClient(socket, {
      onMessage: handleMessage,
      onClose: (closedClient) => {
        clients.delete(closedClient);
        detachClientFromRoom(closedClient);
        cleanupClientRankedQueue(closedClient);
      },
    });
    clients.add(client);

    if (head && head.length > 0) {
      client._handleData(head);
    }
  });

  return {
    server,
    rooms,
    rankedQueue,
    start() {
      return new Promise((resolve, reject) => {
        const onError = (err) => reject(err);
        server.once("error", onError);
        server.listen(port, host, () => {
          server.removeListener("error", onError);
          const addr = server.address();
          resolve({ host: addr.address, port: addr.port });
        });
      });
    },
    stop() {
      clearInterval(pruneTimer);
      for (const client of [...clients]) {
        client.close(1001, "Server shutting down");
        client.socket.destroy();
      }
      clients.clear();
      return new Promise((resolve) => {
        if (!server.listening) {
          resolve();
          return;
        }
        server.close(() => resolve());
      });
    },
  };
}

const isDirectRun = (() => {
  if (!process.argv[1]) return false;
  const arg = process.argv[1].replace(/\\/g, "/").replace(/^\.\//, "");
  const self = (import.meta.filename || "").replace(/\\/g, "/");
  return self.length > 0 && (arg === self || self.endsWith("/" + arg));
})();

if (isDirectRun) {
  const instance = createRoomServer();
  instance.start().then(({ host, port }) => {
    console.log(`[mazerel-room-server] listening on ws://${host}:${port} (health: http://${host}:${port}/health)`);
  }).catch((err) => {
    console.error("[mazerel-room-server] failed to start:", err);
    process.exit(1);
  });

  const shutdown = () => {
    instance.stop().then(() => process.exit(0));
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}
