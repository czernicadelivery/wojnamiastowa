/**
 * ============================================================================
 *  WOJNA MIAST — Drop Physics Edition
 *  Frontend: Matter.js physics + Socket.io + Game UI
 * ============================================================================
 */

(() => {
  'use strict';

  // ==========================================================================
  // KONFIGURACJA
  // ==========================================================================

  const CONFIG = {
    MAX_BALLS_ON_SCREEN: 1500,   // próg auto-cleanup
    CLEANUP_BATCH: 40,            // ile najstarszych kulek usuwamy na raz po przekroczeniu progu
    BALL_MIN_RADIUS: 7,
    BALL_MAX_RADIUS: 13,
    SPAWN_STAGGER_MS: 26,         // opóźnienie między kulkami w tej samej paczce (fala, nie ściana)
    POPUP_LIFETIME_MS: 3000,
    POPUP_MAX_VISIBLE: 3,
    WALL_THICKNESS: 40
  };

  // Paleta kolorów kulek — matowa czerń / szarości / biel, premium, zero kiczu
  const BALL_PALETTE = [
    '#111111', '#2B2B2D', '#4A4A4C', '#6E6E70',
    '#9A9A9E', '#C7C8CA', '#E4E5E7', '#FFFFFF'
  ];

  function pickBallColor() {
    return BALL_PALETTE[Math.floor(Math.random() * BALL_PALETTE.length)];
  }

  // ==========================================================================
  // MATTER.JS SETUP
  // ==========================================================================

  const { Engine, Render, Runner, World, Bodies, Body, Composite, Events } = Matter;

  const canvas = document.getElementById('physicsCanvas');
  const vesselWrapper = document.querySelector('.vessel-wrapper');
  const vesselOutline = document.getElementById('vesselOutline');

  const engine = Engine.create();
  engine.gravity.y = 1.0;

  const render = Render.create({
    canvas: canvas,
    engine: engine,
    options: {
      width: vesselWrapper.clientWidth,
      height: vesselWrapper.clientHeight,
      wireframes: false,
      background: 'transparent',
      pixelRatio: Math.min(window.devicePixelRatio || 1, 2)
    }
  });

  Render.run(render);
  const runner = Runner.create();
  Runner.run(runner, engine);

  // Kontener ścian naczynia (przeliczany dynamicznie z rozmiaru DOM elementu vessel-outline)
  let wallBodies = [];

  function buildVesselWalls() {
    // usuń stare ściany
    if (wallBodies.length) {
      Composite.remove(engine.world, wallBodies);
      wallBodies = [];
    }

    const w = render.options.width;
    const h = render.options.height;

    // Kształt naczynia: szerokie u góry, węższe zaokrąglone dno.
    // Realizujemy to przez lekko skośne ściany boczne + dno.
    const outlineRect = vesselOutline.getBoundingClientRect();
    const wrapperRect = vesselWrapper.getBoundingClientRect();

    const leftX = outlineRect.left - wrapperRect.left;
    const rightX = outlineRect.right - wrapperRect.left;
    const topY = outlineRect.top - wrapperRect.top;
    const bottomY = outlineRect.bottom - wrapperRect.top;

    const vesselWidth = rightX - leftX;
    const vesselHeight = bottomY - topY;

    const thickness = CONFIG.WALL_THICKNESS;
    const wallOptions = {
      isStatic: true,
      friction: 0.15,
      restitution: 0.35,
      render: { visible: false }
    };

    // Lewa ściana
    const leftWall = Bodies.rectangle(
      leftX + thickness / 2 - 4,
      topY + vesselHeight / 2,
      thickness,
      vesselHeight * 1.4,
      wallOptions
    );

    // Prawa ściana
    const rightWall = Bodies.rectangle(
      rightX - thickness / 2 + 4,
      topY + vesselHeight / 2,
      thickness,
      vesselHeight * 1.4,
      wallOptions
    );

    // Dno (lekko szersze niż wizualne, żeby kulki nie uciekały w rogach)
    const floor = Bodies.rectangle(
      leftX + vesselWidth / 2,
      bottomY - thickness / 2 + 10,
      vesselWidth + thickness,
      thickness,
      wallOptions
    );

    // Delikatne skosy przy dnie, by kulki układały się naturalnie (efekt "misy")
    const bevelLeft = Bodies.rectangle(
      leftX + vesselWidth * 0.14,
      bottomY - vesselHeight * 0.06,
      vesselWidth * 0.32,
      thickness * 0.7,
      { ...wallOptions, angle: -0.34 }
    );
    const bevelRight = Bodies.rectangle(
      rightX - vesselWidth * 0.14,
      bottomY - vesselHeight * 0.06,
      vesselWidth * 0.32,
      thickness * 0.7,
      { ...wallOptions, angle: 0.34 }
    );

    wallBodies = [leftWall, rightWall, floor, bevelLeft, bevelRight];
    Composite.add(engine.world, wallBodies);
  }

  function resizeCanvas() {
    const w = vesselWrapper.clientWidth;
    const h = vesselWrapper.clientHeight;

    render.options.width = w;
    render.options.height = h;
    render.canvas.width = w * (render.options.pixelRatio || 1);
    render.canvas.height = h * (render.options.pixelRatio || 1);
    render.canvas.style.width = w + 'px';
    render.canvas.style.height = h + 'px';
    Render.setPixelRatio(render, render.options.pixelRatio || 1);

    buildVesselWalls();
  }

  window.addEventListener('resize', debounce(resizeCanvas, 200));
  window.addEventListener('orientationchange', () => setTimeout(resizeCanvas, 300));

  // Inicjalne budowanie po tym jak layout jest już wyliczony przez przeglądarkę
  requestAnimationFrame(() => {
    requestAnimationFrame(resizeCanvas);
  });

  function debounce(fn, delay) {
    let t;
    return (...args) => {
      clearTimeout(t);
      t = setTimeout(() => fn(...args), delay);
    };
  }

  // ==========================================================================
  // ZARZĄDZANIE KULKAMI (spawn, cleanup, kolory per-miasto)
  // ==========================================================================

  /** activeBalls: kolejka FIFO wszystkich żywych kulek — do auto-cleanup */
  const activeBalls = [];

  /** Przypisanie koloru per-miasto, żeby kulki jednego miasta były wizualnie spójne */
  const cityColorMap = new Map();
  let colorRotationIndex = 0;

  function getCityColor(cityKey) {
    if (!cityColorMap.has(cityKey)) {
      // Naprzemiennie: matowa czerń / grafit / szarość / biel z czarnym obrysem
      const palette = ['#111111', '#3A3A3C', '#6E6E70', '#EAEAEC'];
      cityColorMap.set(cityKey, palette[colorRotationIndex % palette.length]);
      colorRotationIndex++;
    }
    return cityColorMap.get(cityKey);
  }

  function spawnBall(cityKey) {
    const w = render.options.width;
    const outlineRect = vesselOutline.getBoundingClientRect();
    const wrapperRect = vesselWrapper.getBoundingClientRect();
    const leftX = outlineRect.left - wrapperRect.left;
    const rightX = outlineRect.right - wrapperRect.left;
    const vesselWidth = rightX - leftX;

    const radius = CONFIG.BALL_MIN_RADIUS + Math.random() * (CONFIG.BALL_MAX_RADIUS - CONFIG.BALL_MIN_RADIUS);
    const spawnX = leftX + vesselWidth * 0.5 + (Math.random() - 0.5) * vesselWidth * 0.6;
    const spawnY = -30 - Math.random() * 60;

    const color = getCityColor(cityKey);
    const isLight = color === '#EAEAEC' || color === '#FFFFFF';

    const ball = Bodies.circle(spawnX, spawnY, radius, {
      restitution: 0.55,
      friction: 0.08,
      frictionAir: 0.001,
      density: 0.0018,
      render: {
        fillStyle: color,
        strokeStyle: isLight ? 'rgba(17,17,17,0.14)' : 'rgba(0,0,0,0.08)',
        lineWidth: isLight ? 1.5 : 0
      }
    });

    Body.setAngularVelocity(ball, (Math.random() - 0.5) * 0.2);
    Body.setVelocity(ball, { x: (Math.random() - 0.5) * 1.5, y: 0 });

    ball._spawnTime = Date.now();
    ball._cityKey = cityKey;

    Composite.add(engine.world, ball);
    activeBalls.push(ball);

    enforceCleanupThreshold();
  }

  /** Auto-cleanup: gdy przekroczymy próg, usuwamy najstarsze kulki z fade-out */
  function enforceCleanupThreshold() {
    if (activeBalls.length <= CONFIG.MAX_BALLS_ON_SCREEN) return;

    const overflow = activeBalls.length - CONFIG.MAX_BALLS_ON_SCREEN;
    const toRemoveCount = Math.max(overflow, CONFIG.CLEANUP_BATCH);
    const toRemove = activeBalls.splice(0, toRemoveCount);

    fadeOutAndRemove(toRemove);
  }

  function fadeOutAndRemove(balls) {
    const steps = 6;
    let step = 0;

    const interval = setInterval(() => {
      step++;
      const alpha = Math.max(0, 1 - step / steps);

      balls.forEach((b) => {
        if (!b.render) return;
        b.render.opacity = alpha;
      });

      if (step >= steps) {
        clearInterval(interval);
        Composite.remove(engine.world, balls);
      }
    }, 30);
  }

  // Fala kulek — spawn z lekkim opóźnieniem między nimi, by uniknąć "ściany" i lagów
  function spawnBallWave(items) {
    items.forEach((item, index) => {
      setTimeout(() => {
        spawnBall(item.cityKey);
      }, index * CONFIG.SPAWN_STAGGER_MS);
    });
  }

  // ==========================================================================
  // UI: PANEL MIAST (max 4)
  // ==========================================================================

  const citiesPanel = document.getElementById('citiesPanel');
  let lastCitiesState = [];

  function renderCitiesPanel(cities) {
    lastCitiesState = cities;
    citiesPanel.innerHTML = '';

    for (let i = 0; i < 4; i++) {
      if (cities[i]) {
        const c = cities[i];
        const card = document.createElement('div');
        card.className = 'city-card';
        card.dataset.key = c.key;
        card.innerHTML = `
          <div class="city-card-name">${escapeHtml(c.name)}</div>
          <div class="city-card-score">${formatNumber(c.score)}<span>kulek</span></div>
        `;
        citiesPanel.appendChild(card);
      } else {
        const placeholder = document.createElement('div');
        placeholder.className = 'city-card city-card-placeholder';
        placeholder.innerHTML = `<span>Wpisz miasto na czacie</span>`;
        citiesPanel.appendChild(placeholder);
      }
    }
  }

  function pulseCityCard(cityKey) {
    const card = citiesPanel.querySelector(`.city-card[data-key="${cssEscape(cityKey)}"]`);
    if (!card) return;
    card.classList.remove('pulse');
    // wymuszenie reflow, by animacja zadziałała ponownie
    void card.offsetWidth;
    card.classList.add('pulse');
  }

  function formatNumber(n) {
    return new Intl.NumberFormat('pl-PL').format(n);
  }

  function escapeHtml(str) {
    const div = document.createElement('div');
    div.textContent = str;
    return div.innerHTML;
  }

  function cssEscape(str) {
    return String(str).replace(/[^a-zA-Z0-9_-]/g, '\\$&');
  }

  // ==========================================================================
  // UI: POPUPY
  // ==========================================================================

  const popupContainer = document.getElementById('popupContainer');
  let activePopups = 0;

  function showPopup(text, type = 'gift') {
    if (activePopups >= CONFIG.POPUP_MAX_VISIBLE) return;
    activePopups++;

    const el = document.createElement('div');
    el.className = `popup ${type}`;
    el.textContent = text;
    popupContainer.appendChild(el);

    setTimeout(() => {
      el.remove();
      activePopups--;
    }, CONFIG.POPUP_LIFETIME_MS);
  }

  // ==========================================================================
  // STATUS POŁĄCZENIA (dot w rogu ekranu)
  // ==========================================================================

  const connectionStatusEl = document.getElementById('connectionStatus');
  const statusTextEl = connectionStatusEl.querySelector('.status-text');

  function updateConnectionStatus(connected, username) {
    connectionStatusEl.classList.toggle('connected', !!connected);
    if (connected) {
      statusTextEl.textContent = username ? `LIVE @${username}` : 'Połączono';
    } else {
      statusTextEl.textContent = 'Oczekiwanie na LIVE...';
    }
  }

  // ==========================================================================
  // SOCKET.IO — komunikacja z backendem
  // ==========================================================================

  const socket = io({
    transports: ['websocket', 'polling'],
    reconnection: true,
    reconnectionDelay: 1500
  });

  socket.on('connect', () => {
    console.log('[SOCKET] Połączono z serwerem gry.');
  });

  socket.on('disconnect', () => {
    updateConnectionStatus(false, null);
  });

  socket.on('status:update', (payload) => {
    updateConnectionStatus(payload.connected, payload.username);
  });

  socket.on('cities:update', (cities) => {
    renderCitiesPanel(cities);
  });

  socket.on('city:replaced', (payload) => {
    // Miasto zostało podmienione — mała informacja wizualna (opcjonalnie można rozbudować)
    console.log(`[GAME] Miasto zamienione: ${payload.newName}`);
  });

  socket.on('balls:drop', (batch) => {
    if (!Array.isArray(batch) || batch.length === 0) return;
    spawnBallWave(batch);

    // pulsujemy kartę miasta dla ostatniego elementu paczki (wizualny feedback)
    const lastItem = batch[batch.length - 1];
    if (lastItem && lastItem.cityKey) {
      pulseCityCard(lastItem.cityKey);
    }
  });

  socket.on('popup:show', (payload) => {
    showPopup(payload.text, payload.type);
  });

  // ==========================================================================
  // DEBUG PANEL (aktywny tylko przy ?debug=1 w URL — do testowania wizuali)
  // ==========================================================================

  const urlParams = new URLSearchParams(window.location.search);
  if (urlParams.get('debug') === '1') {
    const debugPanel = document.getElementById('debugPanel');
    debugPanel.classList.remove('hidden');

    debugPanel.querySelectorAll('button[data-action]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const action = btn.dataset.action;
        const city = document.getElementById('debugCity').value || 'Warszawa';
        const nick = document.getElementById('debugNick').value || 'test_user';

        const payload = { type: action, city, nick };
        if (action === 'gift') payload.coinValue = 100;

        socket.emit('debug:simulate', payload);
      });
    });
  }

  // ==========================================================================
  // INICJALIZACJA
  // ==========================================================================

  renderCitiesPanel([]);
  updateConnectionStatus(false, null);

})();
