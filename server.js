/**
 * ============================================================================
 *  WOJNA MIAST — Drop Physics Edition
 *  TikTok Live Interactive Game — Backend Server
 * ============================================================================
 *  Node.js + Express + Socket.io + tiktok-live-connector
 *
 *  Odpowiedzialny za:
 *   - serwowanie frontendu (public/)
 *   - połączenie z TikTok LIVE (chat, gift, follow, like)
 *   - przeliczanie eventów na "kulki" wg ekonomii gry
 *   - QUEUE SYSTEM: buforowanie i dawkowanie kulek do frontendu,
 *     żeby duże gifty (np. 1000+ kulek) nie zabiły FPS na telefonie
 *   - zarządzanie "aktywnymi miastami" (max 4 widoczne naraz)
 * ============================================================================
 */

'use strict';

const path = require('path');
const express = require('express');
const http = require('http');
const { Server } = require('socket.io');

// tiktok-live-connector — obsługa różnych wersji pakietu (starsze i nowsze exporty)
let WebcastPushConnection;
try {
  const tiktokLib = require('tiktok-live-connector');
  WebcastPushConnection =
    tiktokLib.WebcastPushConnection ||
    tiktokLib.TikTokLiveConnection ||
    tiktokLib.default;
} catch (err) {
  console.error('[BOOT] Nie udało się załadować tiktok-live-connector:', err.message);
}

// ============================================================================
// KONFIGURACJA
// ============================================================================

const PORT = process.env.PORT || 3000;
const TIKTOK_USERNAME = (process.env.TIKTOK_USERNAME || '').replace(/^@/, '').trim();
const MAX_VISIBLE_CITIES = 4;
const RECONNECT_DELAY_MS = 15000;

// Ekonomia gry — 1 punkt licznika = 1 fizyczna kulka
const ECONOMY = {
  COMMENT_CITY: 1,        // komentarz z nazwą miasta = 1 kulka
  LIKES_PER_BALL: 100,    // 100 polubień = 1 kulka
  FOLLOW: 5,               // follow = 5 kulek z nickiem
  ROSE_DIAMONDS: 1,        // 1 diament (róża) = próg
  ROSE_BALLS: 10,           // ... = 10 kulek
  GIFT_COIN_MULTIPLIER: 10 // inne gifty: wartość w monetach x 10
};

// Dawkowanie kolejki (anty-crash / 60 FPS na telefonie)
const QUEUE_CONFIG = {
  TICK_MS: 120,          // co ile ms wysyłamy paczkę kulek do frontu
  MAX_BALLS_PER_TICK: 18, // maksymalnie tyle kulek w jednej paczce
  MAX_QUEUE_SIZE: 6000    // hard cap kolejki — zabezpieczenie przed spamem giftów
};

// ============================================================================
// APP SETUP
// ============================================================================

const app = express();
const server = http.createServer(app);
const io = new Server(server, {
  cors: { origin: '*' },
  pingInterval: 10000,
  pingTimeout: 15000
});

app.use(express.static(path.join(__dirname, 'public')));

// Prosty health-check endpoint (przydatny dla Render/Railway)
app.get('/healthz', (req, res) => {
  res.status(200).json({
    status: 'ok',
    connected: tiktokConnected,
    room: TIKTOK_USERNAME || null,
    queueLength: ballQueue.length,
    activeCities: Array.from(activeCities.keys())
  });
});

// Fallback SPA
app.get('*', (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'index.html'));
});

// ============================================================================
// STAN GRY: aktywne miasta (max 4 widoczne naraz w UI)
// ============================================================================

/**
 * activeCities: Map<cityKey, { name, score, lastActivity }>
 * cityKey = znormalizowana nazwa (lowercase, bez diakrytyków) — używana jako ID
 */
const activeCities = new Map();

function normalizeCityKey(rawName) {
  return rawName
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '') // usuń diakrytyki (ą->a, ł->l itd. częściowo)
    .replace(/[^a-z0-9]/g, '')
    .trim();
}

function prettifyCityName(rawName) {
  const trimmed = rawName.trim();
  if (!trimmed) return trimmed;
  return trimmed
    .split(/\s+/)
    .map(w => w.charAt(0).toUpperCase() + w.slice(1).toLowerCase())
    .join(' ');
}

/**
 * Rejestruje aktywność miasta. Jeśli nie ma go wśród 4 widocznych,
 * a jest miejsce — dodaje. Jeśli brak miejsca — podmienia najmniej
 * aktywne miasto (najstarsza aktywność), by dynamicznie ożywiać planszę.
 */
function touchCity(rawName) {
  const key = normalizeCityKey(rawName);
  if (!key || key.length < 2 || key.length > 24) return null;

  const displayName = prettifyCityName(rawName);

  if (activeCities.has(key)) {
    const city = activeCities.get(key);
    city.lastActivity = Date.now();
    return key;
  }

  if (activeCities.size < MAX_VISIBLE_CITIES) {
    activeCities.set(key, {
      name: displayName,
      score: 0,
      lastActivity: Date.now()
    });
    return key;
  }

  // Brak miejsca -> znajdź najmniej aktywne (najstarsze lastActivity) i podmień
  let oldestKey = null;
  let oldestTime = Infinity;
  for (const [k, v] of activeCities.entries()) {
    if (v.lastActivity < oldestTime) {
      oldestTime = v.lastActivity;
      oldestKey = k;
    }
  }

  if (oldestKey) {
    activeCities.delete(oldestKey);
    activeCities.set(key, {
      name: displayName,
      score: 0,
      lastActivity: Date.now()
    });
    io.emit('city:replaced', { removedKey: oldestKey, newKey: key, newName: displayName });
    return key;
  }

  return null;
}

function addScoreToCity(cityKey, amount) {
  const city = activeCities.get(cityKey);
  if (!city) return;
  city.score += amount;
  city.lastActivity = Date.now();
}

function broadcastCitiesState() {
  const cities = Array.from(activeCities.entries()).map(([key, c]) => ({
    key,
    name: c.name,
    score: c.score
  }));
  io.emit('cities:update', cities);
}

// ============================================================================
// QUEUE SYSTEM — anty-crash bufor kulek
// ============================================================================

/**
 * Każdy element kolejki to pojedyncza kulka do wypuszczenia:
 * { cityKey, cityName, color, nick, sourceType }
 */
let ballQueue = [];

function enqueueBalls(cityKey, cityName, count, meta = {}) {
  if (!cityKey || count <= 0) return;

  const spaceLeft = QUEUE_CONFIG.MAX_QUEUE_SIZE - ballQueue.length;
  if (spaceLeft <= 0) return;

  const toAdd = Math.min(count, spaceLeft);
  for (let i = 0; i < toAdd; i++) {
    ballQueue.push({
      cityKey,
      cityName,
      nick: meta.nick || null,
      sourceType: meta.sourceType || 'comment'
    });
  }

  addScoreToCity(cityKey, toAdd);
  broadcastCitiesState();
}

// Główny "tick" dawkujący kulki do frontendu w małych paczkach
setInterval(() => {
  if (ballQueue.length === 0) return;

  const batchSize = Math.min(QUEUE_CONFIG.MAX_BALLS_PER_TICK, ballQueue.length);
  const batch = ballQueue.splice(0, batchSize);

  io.emit('balls:drop', batch);
}, QUEUE_CONFIG.TICK_MS);

// ============================================================================
// SOCKET.IO — komunikacja z frontendem (overlay w przeglądarce / OBS)
// ============================================================================

let tiktokConnected = false;
let connectedClients = 0;

io.on('connection', (socket) => {
  connectedClients++;
  console.log(`[SOCKET] Klient połączony (${connectedClients} aktywnych)`);

  // Wyślij aktualny stan gry nowemu klientowi
  socket.emit('status:update', {
    connected: tiktokConnected,
    username: TIKTOK_USERNAME || null
  });
  broadcastCitiesState();

  socket.on('disconnect', () => {
    connectedClients--;
    console.log(`[SOCKET] Klient rozłączony (${connectedClients} aktywnych)`);
  });

  // Tryb testowy z panelu overlay (przydatny do sprawdzenia wizuali bez live)
  socket.on('debug:simulate', (payload) => {
    if (!payload || !payload.type) return;
    handleDebugSimulation(payload);
  });
});

function handleDebugSimulation(payload) {
  const cityName = payload.city && payload.city.trim() ? payload.city.trim() : 'Warszawa';
  const cityKey = touchCity(cityName);
  if (!cityKey) return;

  switch (payload.type) {
    case 'comment':
      enqueueBalls(cityKey, prettifyCityName(cityName), ECONOMY.COMMENT_CITY, {
        nick: payload.nick || 'widz',
        sourceType: 'comment'
      });
      break;
    case 'like':
      enqueueBalls(cityKey, prettifyCityName(cityName), 1, {
        nick: payload.nick || 'widz',
        sourceType: 'like'
      });
      break;
    case 'follow':
      enqueueBalls(cityKey, prettifyCityName(cityName), ECONOMY.FOLLOW, {
        nick: payload.nick || 'nowy_follower',
        sourceType: 'follow'
      });
      io.emit('popup:show', {
        text: `@${payload.nick || 'nowy_follower'} zaczął(-ęła) obserwować! +${ECONOMY.FOLLOW} kulek dla ${prettifyCityName(cityName)}`,
        type: 'follow'
      });
      break;
    case 'rose':
      enqueueBalls(cityKey, prettifyCityName(cityName), ECONOMY.ROSE_BALLS, {
        nick: payload.nick || 'widz',
        sourceType: 'gift'
      });
      io.emit('popup:show', {
        text: `@${payload.nick || 'widz'} wysyła Różę na ${prettifyCityName(cityName).toUpperCase()}! +${ECONOMY.ROSE_BALLS} kulek`,
        type: 'gift'
      });
      break;
    case 'gift': {
      const coinValue = Number(payload.coinValue) || 100;
      const balls = coinValue * ECONOMY.GIFT_COIN_MULTIPLIER;
      enqueueBalls(cityKey, prettifyCityName(cityName), balls, {
        nick: payload.nick || 'widz',
        sourceType: 'gift'
      });
      io.emit('popup:show', {
        text: `@${payload.nick || 'widz'} zsyła ${balls} kulek na ${prettifyCityName(cityName).toUpperCase()}!`,
        type: 'gift-big'
      });
      break;
    }
    default:
      break;
  }
}

// ============================================================================
// TIKTOK LIVE CONNECTION
// ============================================================================

let tiktokConnection = null;

/**
 * Prosty parser — wyciąga potencjalną nazwę miasta z komentarza.
 * Zasada: bierzemy cały komentarz (przycięty), max 24 znaki, min 2 znaki,
 * odrzucamy wiadomości zawierające tylko emoji/linki/komendy.
 * To celowo proste rozwiązanie — widz wpisuje SAMĄ nazwę miasta na czacie.
 */
function extractCityFromComment(comment) {
  if (!comment) return null;
  const cleaned = comment
    .replace(/https?:\/\/\S+/g, '')
    .replace(/[^\p{L}\p{N}\s\-]/gu, '') // usuń emoji/symbole, zostaw litery/cyfry/spacje/myślnik
    .trim();

  if (!cleaned) return null;
  if (cleaned.length < 2 || cleaned.length > 24) return null;
  // Odrzuć jeśli to więcej niż 3 słowa (raczej nie jest to nazwa miasta, tylko zdanie)
  if (cleaned.split(/\s+/).length > 3) return null;

  return cleaned;
}

function startTikTokConnection() {
  if (!WebcastPushConnection) {
    console.error('[TIKTOK] Biblioteka tiktok-live-connector niedostępna — pomijam połączenie.');
    return;
  }

  if (!TIKTOK_USERNAME) {
    console.warn('[TIKTOK] Brak zmiennej środowiskowej TIKTOK_USERNAME — serwer działa w trybie DEMO (tylko debug:simulate).');
    return;
  }

  console.log(`[TIKTOK] Próba połączenia z @${TIKTOK_USERNAME} ...`);

  tiktokConnection = new WebcastPushConnection(TIKTOK_USERNAME, {
    processInitialData: false,
    enableExtendedGiftInfo: true,
    enableWebsocketUpgrade: true,
    requestPollingIntervalMs: 2000
  });

  tiktokConnection.connect()
    .then((state) => {
      tiktokConnected = true;
      console.log(`[TIKTOK] Połączono! roomId=${state.roomId}`);
      io.emit('status:update', { connected: true, username: TIKTOK_USERNAME });
    })
    .catch((err) => {
      tiktokConnected = false;
      console.error('[TIKTOK] Błąd połączenia:', err.message || err);
      io.emit('status:update', { connected: false, username: TIKTOK_USERNAME });
      scheduleReconnect();
    });

  // --- CHAT / KOMENTARZE -> miasto = 1 kulka ---
  tiktokConnection.on('chat', (data) => {
    try {
      const cityRaw = extractCityFromComment(data.comment);
      if (!cityRaw) return;

      const cityKey = touchCity(cityRaw);
      if (!cityKey) return;

      enqueueBalls(cityKey, prettifyCityName(cityRaw), ECONOMY.COMMENT_CITY, {
        nick: data.uniqueId,
        sourceType: 'comment'
      });
    } catch (e) {
      console.error('[TIKTOK] Błąd obsługi chat:', e.message);
    }
  });

  // --- LIKES -> 100 tapów = 1 kulka (przypisujemy do ostatnio aktywnego miasta) ---
  let likeAccumulator = 0;
  tiktokConnection.on('like', (data) => {
    try {
      const likeCount = data.likeCount || 1;
      likeAccumulator += likeCount;

      if (likeAccumulator >= ECONOMY.LIKES_PER_BALL) {
        const ballsEarned = Math.floor(likeAccumulator / ECONOMY.LIKES_PER_BALL);
        likeAccumulator = likeAccumulator % ECONOMY.LIKES_PER_BALL;

        const targetCityKey = getMostActiveCityKey();
        if (targetCityKey) {
          const city = activeCities.get(targetCityKey);
          enqueueBalls(targetCityKey, city.name, ballsEarned, {
            nick: data.uniqueId,
            sourceType: 'like'
          });
        }
      }
    } catch (e) {
      console.error('[TIKTOK] Błąd obsługi like:', e.message);
    }
  });

  // --- FOLLOW -> 5 kulek z nickiem ---
  tiktokConnection.on('follow', (data) => {
    try {
      const targetCityKey = getMostActiveCityKey();
      if (!targetCityKey) return;
      const city = activeCities.get(targetCityKey);

      enqueueBalls(targetCityKey, city.name, ECONOMY.FOLLOW, {
        nick: data.uniqueId,
        sourceType: 'follow'
      });

      io.emit('popup:show', {
        text: `@${data.uniqueId} zaczął(-ęła) obserwować! +${ECONOMY.FOLLOW} kulek dla ${city.name.toUpperCase()}`,
        type: 'follow'
      });
    } catch (e) {
      console.error('[TIKTOK] Błąd obsługi follow:', e.message);
    }
  });

  // --- GIFTS -> Róża = 10 kulek, inne = wartość monet x 10 ---
  tiktokConnection.on('gift', (data) => {
    try {
      // W tiktok-live-connector, dla giftów "combo" (streakable) czekamy na koniec serii
      if (data.giftType === 1 && !data.repeatEnd) {
        return; // gift w trakcie combo — czekamy na finalne repeatEnd
      }

      const targetCityKey = getMostActiveCityKey();
      if (!targetCityKey) return;
      const city = activeCities.get(targetCityKey);

      const repeatCount = data.repeatCount || 1;
      const diamondValue = data.diamondCount || 1;
      const isRose = diamondValue === ECONOMY.ROSE_DIAMONDS;

      let totalBalls;
      if (isRose) {
        totalBalls = ECONOMY.ROSE_BALLS * repeatCount;
      } else {
        // "wartość w monetach" — traktujemy diamentCount jako proxy wartości monetowej gifta
        const coinValue = diamondValue * repeatCount;
        totalBalls = coinValue * ECONOMY.GIFT_COIN_MULTIPLIER;
      }

      enqueueBalls(targetCityKey, city.name, totalBalls, {
        nick: data.uniqueId,
        sourceType: 'gift'
      });

      io.emit('popup:show', {
        text: `@${data.uniqueId} zsyła ${totalBalls} kulek na ${city.name.toUpperCase()}!`,
        type: totalBalls >= 200 ? 'gift-big' : 'gift'
      });
    } catch (e) {
      console.error('[TIKTOK] Błąd obsługi gift:', e.message);
    }
  });

  tiktokConnection.on('disconnected', () => {
    tiktokConnected = false;
    console.warn('[TIKTOK] Rozłączono z livem.');
    io.emit('status:update', { connected: false, username: TIKTOK_USERNAME });
    scheduleReconnect();
  });

  tiktokConnection.on('streamEnd', () => {
    tiktokConnected = false;
    console.warn('[TIKTOK] Stream zakończony przez hosta.');
    io.emit('status:update', { connected: false, username: TIKTOK_USERNAME });
    scheduleReconnect();
  });

  tiktokConnection.on('error', (err) => {
    console.error('[TIKTOK] Błąd połączenia (event error):', err && err.message ? err.message : err);
  });
}

function getMostActiveCityKey() {
  if (activeCities.size === 0) return null;
  let bestKey = null;
  let bestTime = -Infinity;
  for (const [k, v] of activeCities.entries()) {
    if (v.lastActivity > bestTime) {
      bestTime = v.lastActivity;
      bestKey = k;
    }
  }
  return bestKey;
}

let reconnectTimer = null;
function scheduleReconnect() {
  if (reconnectTimer) return;
  reconnectTimer = setTimeout(() => {
    reconnectTimer = null;
    console.log('[TIKTOK] Próba ponownego połączenia...');
    startTikTokConnection();
  }, RECONNECT_DELAY_MS);
}

// ============================================================================
// START SERWERA
// ============================================================================

server.listen(PORT, () => {
  console.log('============================================================');
  console.log(`  WOJNA MIAST — Drop Physics Edition`);
  console.log(`  Serwer działa na porcie ${PORT}`);
  console.log(`  TikTok username: ${TIKTOK_USERNAME || '(nie ustawiono — tryb DEMO)'}`);
  console.log('============================================================');
  startTikTokConnection();
});

process.on('uncaughtException', (err) => {
  console.error('[FATAL] Nieobsłużony wyjątek:', err);
});

process.on('unhandledRejection', (reason) => {
  console.error('[FATAL] Nieobsłużone odrzucenie promise:', reason);
});
