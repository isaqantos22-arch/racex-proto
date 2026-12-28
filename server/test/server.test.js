const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { io: ioClient } = require('socket.io-client');
const { createServer } = require('../index');
const { generateRoomCode, ROOM_CODE_ALPHABET } = require('../utils');

let srv;
let url;
const clients = [];

before(async () => {
  srv = createServer({
    maxRooms: 3,
    minPlayers: 2,
    reconnectGraceMs: 300,
    voteMs: 400,
    sessionOptions: { tickMs: 50, startDelayMs: 200, finishGraceMs: 500, loadTimeoutMs: 1500, goLeadMs: 50, closingMs: 150 },
  });
  await new Promise((r) => srv.server.listen(0, r));
  url = `http://localhost:${srv.server.address().port}`;
});

after(async () => {
  for (const c of clients) c.close();
  await srv.close();
});

function connect() {
  const c = ioClient(url, { transports: ['websocket'], forceNew: true, reconnection: false });
  clients.push(c);
  return new Promise((resolve) => c.on('connect', () => resolve(c)));
}

function once(client, event, predicate = () => true, timeout = 2000) {
  return new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error(`timeout esperando ${event}`)), timeout);
    const handler = (data) => {
      if (!predicate(data)) return;
      clearTimeout(t);
      client.off(event, handler);
      resolve(data);
    };
    client.on(event, handler);
  });
}

async function createRoomWithTwo() {
  const host = await connect();
  const created = once(host, 'room:created');
  const hostJoined = once(host, 'room:joined', (d) => d.token);
  host.emit('room:create', { hostName: 'Ana' });
  const { roomCode } = await created;
  const hostInfo = await hostJoined;
  const guest = await connect();
  const guestJoined = once(guest, 'room:joined', (d) => d.token);
  guest.emit('room:join', { roomCode: roomCode.toLowerCase(), playerName: 'Bruno' });
  const guestInfo = await guestJoined;
  return { host, guest, roomCode, hostInfo, guestInfo };
}

async function startRace(host, guest) {
  const bothReady = once(host, 'room:joined', (d) => d.players.length === 2 && d.players.every((p) => p.ready));
  host.emit('player:ready', { ready: true });
  guest.emit('player:ready', { ready: true });
  await bothReady;
  const hostStart = once(host, 'game:start');
  const guestStart = once(guest, 'game:start');
  host.emit('room:start');
  return Promise.all([hostStart, guestStart]);
}

test('código de sala tem 6 caracteres sem ambíguos', () => {
  for (let i = 0; i < 200; i++) {
    const code = generateRoomCode();
    assert.equal(code.length, 6);
    for (const ch of code) assert.ok(ROOM_CODE_ALPHABET.includes(ch));
    assert.ok(!/[O0I1]/.test(code));
  }
});

test('GET /health responde ok', async () => {
  const res = await fetch(`${url}/health`);
  const body = await res.json();
  assert.equal(body.ok, true);
  assert.equal(typeof body.rooms, 'number');
});

test('time:sync retorna horário do servidor', async () => {
  const c = await connect();
  const res = await c.timeout(1000).emitWithAck('time:sync', 123);
  assert.equal(res.client, 123);
  assert.ok(Math.abs(res.server - Date.now()) < 1000);
  c.close();
});

test('criar e entrar na sala, código inválido gera erro', async () => {
  const { host, guest, roomCode, hostInfo, guestInfo } = await createRoomWithTwo();
  assert.match(roomCode, /^[A-Z2-9]{6}$/);
  assert.equal(hostInfo.hostId, hostInfo.playerId);
  assert.equal(guestInfo.players.length, 2);

  const bad = await connect();
  const err = once(bad, 'room:error');
  bad.emit('room:join', { roomCode: 'ZZZZZZ', playerName: 'X' });
  assert.equal((await err).message, 'Código de sala inválido');
  host.close(); guest.close(); bad.close();
});

test('somente host altera configurações e valores são validados', async () => {
  const { host, guest } = await createRoomWithTwo();
  const err = once(guest, 'room:error');
  guest.emit('room:settings', { laps: 5 });
  assert.match((await err).message, /host/);

  const upd = once(guest, 'room:joined', (d) => d.settings.laps === 5);
  host.emit('room:settings', { trackId: 'city', laps: 5, totalCars: 99, difficulty: 'expert' });
  const d = await upd;
  assert.equal(d.settings.trackId, 'city');
  assert.equal(d.settings.totalCars, 8);
  assert.equal(d.settings.difficulty, 'expert');

  const carUpd = once(host, 'room:joined', (x) => x.players.some((p) => p.carModel === 'storm'));
  guest.emit('player:join', { carModel: 'storm', carColor: 3 });
  const c = await carUpd;
  assert.equal(c.players.find((p) => p.carModel === 'storm').carColor, 3);
  host.close(); guest.close();
});

test('sala de KART: pista, limites e carro de kart; fora dela, nada de kart', async () => {
  const { host, guest } = await createRoomWithTwo();
  const set = async (data) => { const p = once(host, 'room:joined'); host.emit('room:settings', data); return (await p).settings; };

  let s = await set({ category: 'kart', trackId: 'kartserra', laps: 50, totalCars: 24, pitStops: true, weather: 'heavy' });
  assert.deepEqual([s.category, s.trackId, s.laps, s.totalCars, s.pitStops, s.weather], ['kart', 'kartserra', 30, 20, false, '']);
  s = await set({ trackId: 'desert' });
  assert.equal(s.trackId, 'kartvale');   // pista de carro não entra na sala de kart
  s = await set({ trackId: 'kartvale', laps: 5, totalCars: 6 });
  assert.deepEqual([s.trackId, s.laps, s.totalCars], ['kartvale', 5, 6]);

  // o convidado mandou o kart, o anfitrião esqueceu (ficou com carro): os dois largam de kart, com a cor e o número de cada um
  guest.emit('player:join', { carModel: 'kart', carColor: 7, carNumber: 27 });
  host.emit('player:join', { carModel: 'falcon', carColor: 3, carNumber: 500 });
  const [a, b] = await startRace(host, guest);
  assert.equal(a.category, 'kart');
  assert.equal(a.trackId, 'kartvale');
  assert.equal(a.startPositions.length, 6);
  const people = a.startPositions.filter((p) => !p.isAI).map((p) => [p.name, p.carModel, p.carColor, p.carNumber]).sort();
  assert.deepEqual(people, [['Ana', 'kart', 3, 0], ['Bruno', 'kart', 7, 27]]);
  assert.deepEqual(b.startPositions, a.startPositions);   // o mesmo grid nos dois aparelhos
  host.close(); guest.close();
  await new Promise((r) => setTimeout(r, 700));
});

test('sala de carro não aceita pista nem carro de kart', async () => {
  const { host, guest } = await createRoomWithTwo();
  const back = once(host, 'room:joined');
  host.emit('room:settings', { trackId: 'kartvale', category: 'gt', totalCars: 24 });
  const s = (await back).settings;
  assert.deepEqual([s.trackId, s.category, s.totalCars], ['forest', 'gt', 24]);
  guest.emit('player:join', { carModel: 'kart', carColor: 1 });
  const [a] = await startRace(host, guest);
  assert.ok(a.startPositions.every((p) => p.carModel !== 'kart'));
  host.close(); guest.close();
  await new Promise((r) => setTimeout(r, 700));
});

test('sala de CARRO: o número de cada jogador chega igual a todos, também no reinício', async () => {
  const { host, guest } = await createRoomWithTwo();
  const cat = once(host, 'room:joined');
  host.emit('room:settings', { category: 'f1' });
  await cat;
  host.emit('player:join', { carModel: 'f1', carColor: 2, carNumber: 44 });
  guest.emit('player:join', { carModel: 'formulac2', carColor: 5, carNumber: 7 });
  const [a, b] = await startRace(host, guest);
  const numbers = (s) => s.startPositions.filter((p) => !p.isAI).map((p) => [p.name, p.carNumber]).sort();
  assert.deepEqual(numbers(a), [['Ana', 44], ['Bruno', 7]]);
  assert.deepEqual(b.startPositions, a.startPositions);   // a mesma lista nos dois aparelhos

  // trocar só a cor não apaga o número; o reinício por votação leva o mesmo
  guest.emit('player:join', { carColor: 6 });
  const again = [once(host, 'game:start'), once(guest, 'game:start')];
  const asked = once(guest, 'vote:start');
  host.emit('vote:request', { kind: 'restart' });
  guest.emit('vote:answer', { voteId: (await asked).voteId, yes: true });
  const [c, d] = await Promise.all(again);
  assert.deepEqual(numbers(c), [['Ana', 44], ['Bruno', 7]]);
  assert.deepEqual(d.startPositions, c.startPositions);
  host.close(); guest.close();
  await new Promise((r) => setTimeout(r, 700));
});

test('PRATELEIRA de equipes: vaga ocupada é recusada, a do companheiro é aceita e a IA completa as equipes', async () => {
  const { host, guest } = await createRoomWithTwo();
  const next = (s) => once(s, 'room:joined');
  let upd = next(host);
  host.emit('room:settings', { category: 'f1' });
  let info = await upd;
  const seats = (r) => Object.fromEntries(r.players.map((p) => [p.name, p.seat]));
  assert.deepEqual(seats(info), { Ana: 0, Bruno: 2 });   // cada um entra numa equipe vazia
  const refused = once(guest, 'room:warning'); upd = next(host);
  guest.emit('player:join', { seat: 0 });
  assert.match((await refused).message, /já é de Ana/); await upd;
  upd = next(host);
  guest.emit('player:join', { seat: 99 });               // vaga que não existe: fica como estava
  assert.deepEqual(seats(await upd), { Ana: 0, Bruno: 2 });
  upd = next(host);
  guest.emit('player:join', { seat: 1 });
  assert.deepEqual(seats(await upd), { Ana: 0, Bruno: 1 });
  const [a, b] = await startRace(host, guest);
  assert.deepEqual(b.startPositions, a.startPositions);
  const all = a.startPositions.map((p) => p.seat);
  assert.equal(new Set(all).size, all.length);            // ninguém divide vaga
  assert.deepEqual([...all].sort((x, y) => x - y), [...Array(all.length).keys()]);
  host.close(); guest.close();
  await new Promise((r) => setTimeout(r, 700));
});

test('PRATELEIRA: sala cheia não repete vaga, e quem fica sem vaga na troca de categoria ganha outra', () => {
  const RoomManager = require('../RoomManager');
  const m = Object.create(RoomManager.prototype);
  const room = { settings: { category: 'gt' }, players: new Map() };
  for (let i = 0; i < 22; i++) room.players.set(i, { seat: m.freeSeat(room) });
  assert.deepEqual([...room.players.values()].slice(0, 12).map((p) => p.seat), [0, 2, 4, 6, 8, 10, 12, 14, 16, 18, 20, 22]);
  const ok = (total) => { const s = [...room.players.values()].map((p) => p.seat); assert.equal(new Set(s).size, 22); assert.ok(s.every((x) => x >= 0 && x < total)); };
  ok(24);
  room.settings.category = 'f1'; m.fixSeats(room); ok(22);
});

test('iniciar exige todos prontos; corrida completa com ranking', async () => {
  const { host, guest, hostInfo, guestInfo } = await createRoomWithTwo();
  const err = once(host, 'room:error');
  host.emit('room:start');
  assert.equal((await err).message, 'Nem todos estão prontos');

  const [start] = await startRace(host, guest);
  assert.equal(start.startPositions.length, 8);
  assert.equal(start.startPositions.filter((p) => p.isAI).length, 6);
  assert.ok(start.startAt > Date.now());
  assert.equal(new Set(start.startPositions.map((p) => p.slot)).size, 8);

  const update = once(guest, 'game:update', (d) => d.players.some((p) => p.id === hostInfo.playerId));
  host.emit('player:position', { x: 1.2345, y: 0, z: 2, rotation: 90.6, speed: 10, lap: 1, checkpoint: 0, t: 1 });
  const u = await update;
  const hp = u.players.find((p) => p.id === hostInfo.playerId);
  assert.equal(hp.x, 1.23);
  assert.equal(hp.rotation, 91);

  // Respawn / VOLTAR À PISTA / reposição do pit: o salto é ACEITO (antes o carro ficava congelado na tela dos outros).
  const jumped = once(guest, 'game:update', (d) => d.players.some((p) => p.id === hostInfo.playerId && p.x === 100));
  host.emit('player:position', { x: 100, y: 0, z: 2, rotation: 0, speed: 10, lap: 1, checkpoint: 0 });
  await jumped;

  host.emit('ai:positions', [{ id: 'ai_0', x: 5, y: 0, z: 5, rotation: 0, speed: 20, lap: 1, finishedTime: 60 }]);
  await new Promise((r) => setTimeout(r, 50));
  const finished = once(host, 'game:finished');
  guest.emit('player:finished', { totalTime: 61, bestLap: 20 });
  host.emit('player:finished', { totalTime: 62, bestLap: 19 });
  const { rankings } = await finished;
  assert.equal(rankings.length, 8);
  assert.equal(rankings[0].id, 'ai_0');
  assert.equal(rankings[1].id, guestInfo.playerId);
  assert.equal(rankings[2].id, hostInfo.playerId);
  assert.equal(rankings[2].name, 'Ana');

  const back = once(guest, 'room:joined', (d) => d.phase === 'lobby');
  host.emit('room:return');
  const lobby = await back;
  assert.ok(lobby.players.every((p) => !p.ready));
  host.close(); guest.close();
});

test('entrar durante corrida é bloqueado', async () => {
  const { host, guest, roomCode } = await createRoomWithTwo();
  await startRace(host, guest);
  const late = await connect();
  const err = once(late, 'room:error');
  late.emit('room:join', { roomCode, playerName: 'Tarde' });
  assert.equal((await err).message, 'Corrida em andamento');
  host.close(); guest.close(); late.close();
});

test('host saindo na corrida passa host ao mais antigo; reconexão por token', async () => {
  const { host, guest, roomCode, guestInfo, hostInfo } = await createRoomWithTwo();
  await startRace(host, guest);
  const third = await connect();
  const hostChange = once(guest, 'room:host');
  const dropped = once(guest, 'player:dropped', (d) => d.playerId === hostInfo.playerId);
  host.close();
  assert.equal((await hostChange).hostId, guestInfo.playerId);
  // Caiu no meio da corrida: continua na corrida (carro no automático), não é removido.
  await dropped;

  const g2 = await connect();
  const rj = once(g2, 'room:joined', (d) => d.token);
  guest.close();
  await new Promise((r) => setTimeout(r, 50));
  g2.emit('room:rejoin', { roomCode, token: guestInfo.token });
  const info = await rj;
  assert.equal(info.playerId, guestInfo.playerId);
  g2.close(); third.close();
});

test('limite de salas retorna "Servidor cheio"', async () => {
  await new Promise((r) => setTimeout(r, 400));
  const hosts = [];
  const toCreate = srv.rooms.maxRooms - srv.rooms.count();
  for (let i = 0; i < toCreate; i++) {
    const c = await connect();
    const created = once(c, 'room:created');
    c.emit('room:create', { hostName: `H${i}` });
    await created;
    hosts.push(c);
  }
  const extra = await connect();
  const err = once(extra, 'room:error');
  extra.emit('room:create', { hostName: 'X' });
  assert.equal((await err).message, 'Servidor cheio');
  hosts.forEach((c) => c.close());
  extra.close();
});

test('salas paradas por mais de 30 min são removidas', async () => {
  await new Promise((r) => setTimeout(r, 200));
  const c = await connect();
  const created = once(c, 'room:created');
  c.emit('room:create', { hostName: 'Velho' });
  const { roomCode } = await created;
  const err = once(c, 'room:error');
  srv.rooms.cleanupIdle(Date.now() + 31 * 60 * 1000);
  assert.match((await err).message, /inatividade/);
  assert.equal(srv.rooms.rooms.has(roomCode), false);
  c.close();
});

test('queda na corrida: anfitrião pilota o carro de quem caiu no ritmo dele; ao voltar, retoma', async () => {
  const { host, guest, roomCode, guestInfo } = await createRoomWithTwo();
  await startRace(host, guest);
  const pace = Array(128).fill('55.0').join(';');
  guest.emit('player:loaded', { pace });
  host.emit('player:loaded', { pace: '' });
  await once(host, 'game:go');
  const dropped = once(host, 'player:dropped', (d) => d.playerId === guestInfo.playerId);
  guest.close();
  const d = await dropped;
  assert.equal(d.pace, pace);
  assert.equal(d.name, 'Bruno');
  // O anfitrião transmite o carro de quem caiu junto com a IA.
  const relayed = once(host, 'game:update', (u) => u.players.some((p) => p.id === guestInfo.playerId && p.x === 42));
  host.emit('ai:positions', [{ id: guestInfo.playerId, x: 42, y: 0, z: 1, rotation: 0, speed: 100, lap: 1 }]);
  await relayed;
  await new Promise((r) => setTimeout(r, 400));   // passou a carência de 300 ms: continua na sala
  assert.equal(srv.rooms.rooms.get(roomCode).players.has(guestInfo.playerId), true);
  // Voltou pela senha: o anfitrião é avisado e o carro volta a ser dele.
  const back = once(host, 'player:back', (b) => b.playerId === guestInfo.playerId);
  const g2 = await connect();
  g2.emit('room:rejoin', { roomCode, token: guestInfo.token });
  await back;
  host.close(); g2.close();
  await new Promise((r) => setTimeout(r, 100));
});

test('largada sincronizada: espera todos carregarem e manda o MESMO "vai"', async () => {
  const { host, guest } = await createRoomWithTwo();
  const [start] = await startRace(host, guest);
  assert.equal(start.sync, true);
  assert.equal(start.totalLoss, true);
  assert.equal(start.penalties, true);
  assert.equal(start.assists, true);
  const waiting = once(guest, 'game:waiting', (d) => d.waiting.length === 1 && d.waiting[0] === 'Bruno');
  host.emit('player:loaded');
  await waiting;
  const goHost = once(host, 'game:go');
  const goGuest = once(guest, 'game:go');
  guest.emit('player:loaded');
  const [gh, gg] = await Promise.all([goHost, goGuest]);
  assert.equal(gh.holdMs, gg.holdMs);
  assert.ok(gh.holdMs >= 200 && gh.holdMs <= 3000);
  host.close(); guest.close();
  await new Promise((r) => setTimeout(r, 100));
});

test('placar oficial: o tempo final (com penalidade) decide, não a ordem da mensagem', async () => {
  const { host, guest, hostInfo, guestInfo } = await createRoomWithTwo();
  await startRace(host, guest);
  const finished = once(host, 'game:finished');
  host.emit('player:finished', { totalTime: 70, bestLap: 20, penalty: 0 });
  guest.emit('player:finished', { totalTime: 65, bestLap: 21, penalty: 5 });
  const { rankings } = await finished;
  assert.equal(rankings[0].id, guestInfo.playerId);
  assert.equal(rankings[1].id, hostInfo.playerId);
  assert.equal(rankings[0].penalty, 5);
  host.close(); guest.close();
  await new Promise((r) => setTimeout(r, 100));
});

test('reiniciar: todos aceitam → nova largada na MESMA sala e no mesmo grid', async () => {
  const { host, guest, roomCode } = await createRoomWithTwo();
  const [start1] = await startRace(host, guest);
  const vs = once(guest, 'vote:start');
  host.emit('vote:request', { kind: 'restart' });
  const v = await vs;
  assert.equal(v.kind, 'restart');
  assert.equal(v.byName, 'Ana');
  const res = once(host, 'vote:result');
  const restart = once(guest, 'game:start', (d) => d.round === start1.round + 1);
  guest.emit('vote:answer', { voteId: v.voteId, yes: true });
  assert.equal((await res).accepted, true);
  const start2 = await restart;
  assert.deepEqual(start2.startPositions.map((p) => [p.id, p.slot]), start1.startPositions.map((p) => [p.id, p.slot]));
  assert.equal(srv.rooms.rooms.get(roomCode).players.size, 2);
  host.close(); guest.close();
  await new Promise((r) => setTimeout(r, 100));
});

test('reiniciar: sem resposta no prazo = recusado e a corrida segue', async () => {
  const { host, guest, roomCode } = await createRoomWithTwo();
  await startRace(host, guest);
  const vs = once(guest, 'vote:start');
  host.emit('vote:request', { kind: 'restart' });
  await vs;
  const res = await once(host, 'vote:result', () => true, 3000);
  assert.equal(res.accepted, false);
  assert.deepEqual(res.no, ['Bruno']);
  assert.equal(srv.rooms.rooms.get(roomCode).session.ended, false);
  host.close(); guest.close();
  await new Promise((r) => setTimeout(r, 100));
});

test('jogar novamente: quem aceita continua NA MESMA SALA; quem não responde sai', async () => {
  const { host, guest, roomCode } = await createRoomWithTwo();
  const third = await connect();
  const tj = once(third, 'room:joined', (d) => d.token);
  third.emit('room:join', { roomCode, playerName: 'Caio' });
  await tj;
  const allReady = once(host, 'room:joined', (d) => d.players.length === 3 && d.players.filter((p) => !p.isHost).every((p) => p.ready));
  guest.emit('player:ready', { ready: true });
  third.emit('player:ready', { ready: true });
  await allReady;
  const s1 = once(guest, 'game:start');
  host.emit('room:start');
  const start1 = await s1;
  const early = once(guest, 'room:error');
  guest.emit('vote:request', { kind: 'rematch' });
  assert.match((await early).message, /resultado oficial/);
  const fin = once(guest, 'game:finished');
  host.emit('player:finished', { totalTime: 60 });
  guest.emit('player:finished', { totalTime: 61 });
  third.emit('player:finished', { totalTime: 62 });
  await fin;
  const vs = once(host, 'vote:start');
  guest.emit('vote:request', { kind: 'rematch' });
  const v = await vs;
  assert.equal(v.byName, 'Bruno');
  const kicked = once(third, 'room:kicked');
  const again = once(guest, 'game:start', (d) => d.round === start1.round + 1);
  host.emit('vote:answer', { voteId: v.voteId, yes: true });
  assert.match((await kicked).message, /nova partida/);
  const start2 = await again;
  assert.equal(start2.startPositions.filter((p) => !p.isAI).length, 2);
  assert.equal(srv.rooms.rooms.get(roomCode).players.size, 2);
  host.close(); guest.close(); third.close();
  await new Promise((r) => setTimeout(r, 100));
});

test('sala de espera: quem sai do jogo e volta fica na mesma sala, com as mesmas regras', async () => {
  const host = await connect();
  const hj = once(host, 'room:joined', (d) => d.token);
  host.emit('room:create', { hostName: 'Ana', canReturn: true });
  const { roomCode, token, playerId } = await hj;
  const set = once(host, 'room:joined', (d) => d.settings.laps === 7);
  host.emit('room:settings', { laps: 7 });
  await set;
  host.close();                                  // foi mandar o código
  await new Promise((r) => setTimeout(r, 500));  // mais que a espera da corrida (300 ms)

  const guest = await connect();                 // o amigo entra com o código enquanto o anfitrião está fora
  const gj = once(guest, 'room:joined', (d) => d.token);
  guest.emit('room:join', { roomCode, playerName: 'Bia', canReturn: true });
  const g = await gj;
  assert.equal(g.hostId, playerId);
  assert.equal(g.players.find((p) => p.id === playerId).connected, false);

  const back = await connect();
  const bj = once(back, 'room:joined', (d) => d.token);
  back.emit('room:rejoin', { roomCode, token });
  const b = await bj;
  assert.equal(b.roomCode, roomCode);
  assert.equal(b.hostId, playerId);
  assert.equal(b.settings.laps, 7);
  assert.equal(b.players.length, 2);

  const alone = once(back, 'room:joined', (d) => d.players.length === 1);   // SAIR DA SALA sai na hora
  guest.emit('room:leave', {});
  await alone;
  back.emit('room:leave', {});
  await new Promise((r) => setTimeout(r, 60));
  assert.equal(srv.rooms.rooms.has(roomCode), false);
});

test('sala refeita já nasce com as regras anteriores; versão antiga sai na hora', async () => {
  const host = await connect();
  const hj = once(host, 'room:joined', (d) => d.token);
  host.emit('room:create', { hostName: 'Ana', settings: { laps: 9, assists: false } });
  const h = await hj;
  assert.equal(h.settings.laps, 9);
  assert.equal(h.settings.assists, false);
  host.close();
  await new Promise((r) => setTimeout(r, 60));
  assert.equal(srv.rooms.rooms.has(h.roomCode), false);
});

test('24 pessoas na mesma sala: todas largam e recebem o grid; a 25ª encontra a sala cheia', async () => {
  const host = await connect();
  const hj = once(host, 'room:joined', (d) => d.token);
  host.emit('room:create', { hostName: 'P0' });
  const { roomCode } = await hj;
  const all = [host];
  for (let i = 1; i < 24; i++) {
    const c = await connect();
    const j = once(c, 'room:joined', (d) => d.token);
    c.emit('room:join', { roomCode, playerName: `P${i}` });
    assert.equal((await j).maxHumans, 24);
    all.push(c);
  }
  const extra = await connect();
  const full = once(extra, 'room:full');
  extra.emit('room:join', { roomCode, playerName: 'Sobra' });
  await full;
  const kart = once(host, 'room:warning');       // 24 pessoas não cabem no kart (20)
  host.emit('room:settings', { category: 'kart' });
  await kart;
  const ready = once(host, 'room:joined', (d) => d.players.every((p) => p.isHost || p.ready));
  all.slice(1).forEach((c) => c.emit('player:ready', { ready: true }));
  await ready;
  const starts = all.map((c) => once(c, 'game:start'));
  const gos = all.map((c) => once(c, 'game:go', () => true, 5000));
  host.emit('room:start');
  const s = await Promise.all(starts);
  assert.equal(new Set(s[0].startPositions.filter((p) => !p.isAI).map((p) => p.slot)).size, 24);
  all.forEach((c) => c.emit('player:loaded', { pace: '' }));
  await Promise.all(gos);
  const ups = all.map((c) => once(c, 'game:update', (d) => d.players.length === 24));
  all.forEach((c, i) => c.emit('player:position', { x: 1234.56 + i, y: 1.23, z: -987.65, rotation: 123.4, speed: 234.5, lap: 1, checkpoint: 12, dist: 3456.7, st: 0 }));
  const u = await Promise.all(ups);
  console.log('PACOTE24 bytes', JSON.stringify(u[0]).length);
  all.forEach((c) => c.close());
});

test('jogo em segundo plano na corrida (ligado, sem mandar posição): anfitrião muda, carro no automático, e volta ao mandar', async () => {
  const { host, guest, guestInfo, hostInfo } = await createRoomWithTwo();
  await startRace(host, guest);
  const room = [...srv.rooms.rooms.values()].find((r) => r.players.has(hostInfo.playerId));
  room.session.silentMs = 300;
  const pos = { x: 1, y: 0, z: 1, rotation: 0, speed: 200, lap: 1 };
  host.emit('player:position', pos);
  const move = setInterval(() => guest.emit('player:position', pos), 100);
  const novo = once(guest, 'room:host');
  const caiu = once(guest, 'player:dropped', (d) => d.playerId === hostInfo.playerId);
  assert.equal((await novo).hostId, guestInfo.playerId);
  await caiu;
  const voltou = once(guest, 'player:back', (d) => d.playerId === hostInfo.playerId);
  host.emit('player:position', pos);
  await voltou;
  clearInterval(move);
  host.close(); guest.close();
});

test('placar: quem deu menos voltas fica atrás; a chegada de quem corria vem do anfitrião; colisão da sala vai no game:start', async () => {
  const { host, guest, guestInfo, hostInfo } = await createRoomWithTwo();
  host.emit('room:settings', { collisions: false });
  const start = once(guest, 'game:start');
  await startRace(host, guest);
  assert.equal((await start).collisions, false);
  host.on('game:closing', () => host.emit('race:closed', [
    { id: 'ai_0', finishedTime: 70, bestLap: 21, penalty: 0, laps: 3 },
    { id: 'ai_1', finishedTime: 65, bestLap: 22, penalty: 0, laps: 2 },
  ]));
  const fim = once(guest, 'game:finished');
  host.emit('player:finished', { totalTime: 58, bestLap: 27, laps: 2 });
  guest.emit('player:finished', { totalTime: 63, bestLap: 20, laps: 3 });
  const { rankings } = await fim;
  assert.deepEqual(rankings.slice(0, 4).map((r) => r.id), [guestInfo.playerId, 'ai_0', hostInfo.playerId, 'ai_1']);
  assert.equal(rankings[3].finished, true);
  host.close(); guest.close();
});

test('VSC da sala chega a todos', async () => {
  const { host, guest } = await createRoomWithTwo();
  await startRace(host, guest);
  [...srv.rooms.rooms.values()].forEach((r) => { if (r.session && !r.session.ended) r.phase = 'racing'; });
  const a = once(host, 'race:vsc'); const b = once(guest, 'race:vsc');
  guest.emit('race:vsc', { secs: 25, along: 300, who: 'Bruno' });
  assert.equal((await a).who, 'Bruno'); assert.equal((await b).secs, 25);
  host.close(); guest.close();
});
