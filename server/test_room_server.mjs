/**
 * Automated end-to-end test for MAZEREL zero-dependency WebSocket room server.
 * Run with: node server/test_room_server.mjs
 */

import assert from "node:assert/strict";
import { createRoomServer } from "./room_server.mjs";

class TestSocket {
  constructor(url) {
    this.ws = new WebSocket(url);
    this.queue = [];
    this.waiters = [];

    this.ws.addEventListener("message", (event) => {
      const msg = JSON.parse(String(event.data));
      if (this.waiters.length > 0) {
        const idx = this.waiters.findIndex((w) => !w.predicate || w.predicate(msg));
        if (idx !== -1) {
          const waiter = this.waiters.splice(idx, 1)[0];
          clearTimeout(waiter.timer);
          waiter.resolve(msg);
          return;
        }
      }
      this.queue.push(msg);
    });
  }

  open() {
    if (this.ws.readyState === WebSocket.OPEN) return Promise.resolve();
    return new Promise((resolve, reject) => {
      this.ws.addEventListener("open", () => resolve(), { once: true });
      this.ws.addEventListener("error", (err) => reject(err), { once: true });
    });
  }

  send(obj) {
    this.ws.send(JSON.stringify(obj));
  }

  sendRaw(text) {
    this.ws.send(text);
  }

  next(predicate = null, timeoutMs = 4000) {
    const idx = this.queue.findIndex((m) => !predicate || predicate(m));
    if (idx !== -1) {
      return Promise.resolve(this.queue.splice(idx, 1)[0]);
    }
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        const wi = this.waiters.findIndex((w) => w.resolve === resolve);
        if (wi !== -1) this.waiters.splice(wi, 1);
        reject(new Error(`Timed out waiting for WebSocket message (queued: ${JSON.stringify(this.queue.map((m) => m.type))})`));
      }, timeoutMs);
      this.waiters.push({ predicate, resolve, timer });
    });
  }

  close() {
    if (this.ws.readyState === WebSocket.CLOSED) return Promise.resolve();
    return new Promise((resolve) => {
      this.ws.addEventListener("close", () => resolve(), { once: true });
      this.ws.close();
    });
  }
}

async function run() {
  const srv = createRoomServer({ host: "127.0.0.1", port: 0 });
  const { host, port } = await srv.start();
  const baseHttp = `http://${host}:${port}`;
  const baseWs = `ws://${host}:${port}`;
  const openSockets = [];

  const connect = async () => {
    const sock = new TestSocket(baseWs);
    await sock.open();
    openSockets.push(sock);
    return sock;
  };

  try {
    // 1. Health check & CORS
    const healthRes = await fetch(`${baseHttp}/health`);
    assert.equal(healthRes.status, 200);
    assert.equal(healthRes.headers.get("access-control-allow-origin"), "*");
    const health0 = await healthRes.json();
    assert.deepEqual(health0, { ok: true, rooms: 0, ranked_queue: 0 });

    const optRes = await fetch(`${baseHttp}/health`, { method: "OPTIONS" });
    assert.equal(optRes.status, 204);

    // 2. Connect host & malformed JSON resilience
    const hostWs = await connect();
    hostWs.sendRaw("{not valid json");
    const jsonErr = await hostWs.next((m) => m.type === "error");
    assert.equal(jsonErr.code, "invalid_json");

    // 3. Create room
    hostWs.send({ type: "create_room", display_name: "Alice" });
    const created = await hostWs.next((m) => m.type === "room_created");
    assert.match(created.room_code, /^[ABCDEFGHJKLMNPQRSTUVWXYZ23456789]{6}$/);
    assert.equal(created.seat, 0);
    assert.equal(created.is_host, true);
    assert.ok(typeof created.reconnect_token === "string" && created.reconnect_token.length >= 24);
    assert.equal(created.settings.allow_relocate, false);
    assert.equal(created.settings.mode, "duel");
    assert.equal(created.settings.max_players, 2);

    const roomCode = created.room_code;
    const hostToken = created.reconnect_token;

    const health1 = await (await fetch(`${baseHttp}/health`)).json();
    assert.equal(health1.rooms, 1);

    // 4. Joining nonexistent room fails cleanly
    const guestWs = await connect();
    guestWs.send({ type: "join_room", room_code: "ZZZZZZ", display_name: "Bob" });
    const notFoundErr = await guestWs.next((m) => m.type === "error");
    assert.equal(notFoundErr.code, "room_not_found");

    // 5. Join room as seat 1
    guestWs.send({ type: "join_room", room_code: roomCode, display_name: "Bob" });
    const joined = await guestWs.next((m) => m.type === "room_joined");
    assert.equal(joined.seat, 1);
    assert.equal(joined.is_host, false);
    assert.equal(joined.reconnected, false);
    assert.ok(typeof joined.reconnect_token === "string" && joined.reconnect_token.length >= 24);
    const guestToken = joined.reconnect_token;

    const joinStateHost = await hostWs.next((m) => m.type === "room_state" && m.members.length === 2);
    assert.equal(joinStateHost.members[0].display_name, "Alice");
    assert.equal(joinStateHost.members[1].display_name, "Bob");
    // Tokens must NEVER leak in room_state
    assert.equal(JSON.stringify(joinStateHost).includes(hostToken), false);
    assert.equal(JSON.stringify(joinStateHost).includes(guestToken), false);

    // 6. Non-host cannot update settings
    guestWs.send({
      type: "update_settings",
      room_code: roomCode,
      token: guestToken,
      settings: { wall_stock: 12 },
    });
    const nonHostErr = await guestWs.next((m) => m.type === "error");
    assert.equal(nonHostErr.code, "not_host");

    // 7. Invalid settings rejected cleanly
    hostWs.send({
      type: "update_settings",
      room_code: roomCode,
      token: hostToken,
      settings: { mode: "invalid_mode" },
    });
    const badModeErr = await hostWs.next((m) => m.type === "error");
    assert.equal(badModeErr.code, "invalid_settings");

    hostWs.send({
      type: "update_settings",
      room_code: roomCode,
      token: hostToken,
      settings: { custom_board_json: "{bad-json" },
    });
    const badBoardErr = await hostWs.next((m) => m.type === "error");
    assert.equal(badBoardErr.code, "invalid_settings");

    // 8. Valid custom settings (including allow_relocate: false and large >65KB custom_board_json to verify RFC 6455 16/64-bit frames)
    const customBoard = JSON.stringify({
      name: "Sanctum Workshop Map",
      width: 9,
      height: 9,
      walls: [{ x: 3, y: 4, dir: "h" }],
      padding: "x".repeat(70000), // Forces extended payload length framing (>= 65536 bytes -> opcode len 127)
    });
    hostWs.send({
      type: "update_settings",
      room_code: roomCode,
      token: hostToken,
      settings: {
        preset_id: "workshop_custom",
        board_id: "custom_map_01",
        custom_board_json: customBoard,
        wall_stock: 12,
        start_energy: 2,
        max_energy: 8,
        grant_turns: [4, 8, 12],
        first_seat: 0,
        allow_relocate: false,
        mode: "center_2p",
        max_players: 2,
      },
    });
    const guestSettingsState = await guestWs.next(
      (m) => m.type === "room_state" && m.settings.preset_id === "workshop_custom"
    );
    assert.equal(guestSettingsState.settings.allow_relocate, false);
    assert.equal(guestSettingsState.settings.wall_stock, 12);
    assert.equal(guestSettingsState.settings.start_energy, 2);
    assert.equal(guestSettingsState.settings.max_energy, 8);
    assert.deepEqual(guestSettingsState.settings.grant_turns, [4, 8, 12]);
    assert.equal(guestSettingsState.settings.mode, "center_2p");
    assert.equal(guestSettingsState.settings.custom_board_json, customBoard);

    // 9. Ready check
    hostWs.send({ type: "set_ready", room_code: roomCode, token: hostToken, ready: true });
    await guestWs.next((m) => m.type === "room_state" && m.members[0].ready === true);
    guestWs.send({ type: "set_ready", room_code: roomCode, token: guestToken, ready: true });
    const bothReady = await hostWs.next(
      (m) => m.type === "room_state" && m.members[0].ready && m.members[1].ready
    );
    assert.equal(bothReady.phase, "lobby");

    // 10. Start match
    hostWs.send({ type: "start_match", room_code: roomCode, token: hostToken });
    const startHost = await hostWs.next((m) => m.type === "match_started");
    const startGuest = await guestWs.next((m) => m.type === "match_started");
    assert.equal(startHost.match_seed, startGuest.match_seed);
    assert.equal(typeof startHost.match_seed, "number");
    assert.equal(startHost.first_seat, 0);
    assert.equal(startHost.is_rematch, false);

    // 11. Settings are locked once match started
    hostWs.send({
      type: "update_settings",
      room_code: roomCode,
      token: hostToken,
      settings: { wall_stock: 8 },
    });
    const lockedErr = await hostWs.next((m) => m.type === "error");
    assert.equal(lockedErr.code, "settings_locked");

    // 12. Out-of-turn action rejected
    guestWs.send({
      type: "submit_action",
      room_code: roomCode,
      token: guestToken,
      action: { kind: "MOVE", to: [4, 1] },
      revision: 0,
      state_hash: "abc",
    });
    const turnErr = await guestWs.next((m) => m.type === "error");
    assert.equal(turnErr.code, "not_your_turn");

    // 13. Valid action relay seat 0 -> seat 1
    hostWs.send({
      type: "submit_action",
      room_code: roomCode,
      token: hostToken,
      action: { kind: "MOVE", to: [4, 7] },
      revision: 1,
      state_hash: "hash_1",
    });
    const actHost = await hostWs.next((m) => m.type === "action_committed" && m.sequence === 1);
    const actGuest = await guestWs.next((m) => m.type === "action_committed" && m.sequence === 1);
    assert.equal(actHost.seat, 0);
    assert.equal(actHost.current_turn_seat, 1);
    assert.equal(actGuest.state_hash, "hash_1");
    assert.deepEqual(actGuest.action, { kind: "MOVE", to: [4, 7] });

    // 14. Disconnect guest & reconnect with token without losing state
    await guestWs.close();
    const afterDisconnect = await hostWs.next(
      (m) => m.type === "room_state" && m.members[1].connected === false
    );
    assert.equal(afterDisconnect.sequence, 1);

    const badReconnect = await connect();
    badReconnect.send({
      type: "join_room",
      room_code: roomCode,
      reconnect_token: "wrong_token_value",
    });
    const badTokErr = await badReconnect.next((m) => m.type === "error");
    assert.equal(badTokErr.code, "invalid_token");

    const guestWs2 = await connect();
    guestWs2.send({
      type: "join_room",
      room_code: roomCode,
      reconnect_token: guestToken,
    });
    const rejoined = await guestWs2.next((m) => m.type === "room_joined");
    assert.equal(rejoined.reconnected, true);
    assert.equal(rejoined.seat, 1);
    assert.equal(rejoined.match_seed, startHost.match_seed);
    assert.equal(rejoined.sequence, 1);
    assert.equal(rejoined.current_turn_seat, 1);
    assert.equal(rejoined.action_log.length, 1);

    await hostWs.next((m) => m.type === "room_state" && m.members[1].connected === true);

    // 15. Reconnected guest submits next turn action
    guestWs2.send({
      type: "submit_action",
      room_code: roomCode,
      token: guestToken,
      action: { kind: "PLACE", pos: [4, 2], dir: "h" },
      revision: 2,
      state_hash: "hash_2",
    });
    const act2Host = await hostWs.next((m) => m.type === "action_committed" && m.sequence === 2);
    assert.equal(act2Host.seat, 1);
    assert.equal(act2Host.current_turn_seat, 0);

    // 16. Rematch flips starter
    guestWs2.send({ type: "request_rematch", room_code: roomCode, token: guestToken });
    const rematchHost = await hostWs.next((m) => m.type === "match_started" && m.is_rematch === true);
    const rematchGuest = await guestWs2.next((m) => m.type === "match_started" && m.is_rematch === true);
    assert.equal(rematchHost.first_seat, 1);
    assert.equal(rematchHost.match_number, 2);
    assert.equal(rematchHost.match_seed, rematchGuest.match_seed);

    // 17. Ranked queue stub join / health / leave
    hostWs.send({
      type: "ranked_queue_join",
      id: "player_alice",
      display_name: "Alice",
      elo: 1450,
      mode: "duel",
    });
    const qJoin = await hostWs.next((m) => m.type === "ranked_queue_status");
    assert.equal(qJoin.status, "queued");
    assert.equal(qJoin.id, "player_alice");
    assert.equal(qJoin.elo, 1450);
    assert.equal(qJoin.queue_size, 1);
    assert.equal(qJoin.stub, true);

    const health2 = await (await fetch(`${baseHttp}/health`)).json();
    assert.equal(health2.ranked_queue, 1);

    hostWs.send({ type: "ranked_queue_leave", id: "player_alice" });
    const qLeave = await hostWs.next((m) => m.type === "ranked_queue_status");
    assert.equal(qLeave.status, "left");
    assert.equal(qLeave.removed, true);
    assert.equal(qLeave.queue_size, 0);

    const health3 = await (await fetch(`${baseHttp}/health`)).json();
    assert.equal(health3.ranked_queue, 0);

    console.log("PASS: all room server end-to-end checks passed");
  } finally {
    await Promise.all(openSockets.map((s) => s.close().catch(() => {})));
    await srv.stop();
  }
}

run().catch((err) => {
  console.error("FAIL:", err);
  process.exit(1);
});
