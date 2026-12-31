(() => {
  const reducedMotion = window.matchMedia("(prefers-reduced-motion: reduce)");
  const EASE_OUT = "cubic-bezier(0.16, 1, 0.3, 1)";
  const SOFT = "cubic-bezier(0.2, 0.7, 0.2, 1)";

  /* -------------------------------------------------- motion primitives */

  function placePill(bar, target, instant = false) {
    if (!bar) return;
    let pill = bar.querySelector(":scope > .pill");
    if (!pill) {
      pill = document.createElement("span");
      pill.className = "pill";
      pill.setAttribute("aria-hidden", "true");
      bar.prepend(pill);
    }
    if (!target) {
      pill.hidden = true;
      return;
    }
    pill.hidden = false;
    const to = {
      x: target.offsetLeft,
      y: target.offsetTop,
      w: target.offsetWidth,
      h: target.offsetHeight,
    };
    const from = pill.dataset.x ? {
      x: Number(pill.dataset.x),
      y: Number(pill.dataset.y || 0),
      w: Number(pill.dataset.w),
      h: Number(pill.dataset.h || to.h),
    } : null;
    pill.dataset.x = String(to.x);
    pill.dataset.y = String(to.y);
    pill.dataset.w = String(to.w);
    pill.dataset.h = String(to.h);
    pill.style.transform = `translate(${to.x}px, ${to.y}px)`;
    pill.style.width = `${to.w}px`;
    pill.style.height = `${to.h}px`;
    if (instant || !from || (from.x === to.x && from.y === to.y && from.w === to.w && from.h === to.h) || reducedMotion.matches) return;

    const sameRow = Math.abs(from.y - to.y) < 4;
    if (!sameRow) {
      pill.animate([
        { transform: `translate(${from.x}px, ${from.y}px)`, width: `${from.w}px`, height: `${from.h}px` },
        { transform: `translate(${to.x}px, ${to.y}px)`, width: `${to.w}px`, height: `${to.h}px` },
      ], { duration: 280, easing: EASE_OUT });
      return;
    }

    const right = to.x > from.x;
    const fromR = from.x + from.w;
    const toR = to.x + to.w;
    const left = from.x + (to.x - from.x) * (right ? 0.2 : 0.8);
    const edge = fromR + (toR - fromR) * (right ? 0.8 : 0.2);
    pill.animate([
      { transform: `translate(${from.x}px, ${from.y}px)`, width: `${from.w}px`, easing: "cubic-bezier(0.4, 0, 0.6, 1)" },
      { transform: `translate(${left}px, ${to.y}px) scaleY(.92)`, width: `${Math.max(12, edge - left)}px`, offset: 0.42, easing: EASE_OUT },
      { transform: `translate(${to.x}px, ${to.y}px)`, width: `${to.w}px` },
    ], { duration: 360 });
  }

  function morphText(node, text) {
    if (!node) return;
    const old = node.dataset.label ?? node.textContent;
    node.dataset.label = text;
    if (old === text && node.textContent === text) return;
    if (reducedMotion.matches || !old) {
      node.textContent = text;
      return;
    }
    let same = 0;
    while (same < old.length && same < text.length && old[same] === text[same]) same++;
    const tail = [...text.slice(same)].map((ch, idx) => {
      const span = document.createElement("span");
      span.className = "morph-ch";
      span.textContent = ch === " " ? "\u00a0" : ch;
      span.animate([
        { opacity: 0, filter: "blur(4px)", transform: "translateY(3px)" },
        { opacity: 1, filter: "blur(0)", transform: "none" },
      ], { duration: 300, delay: idx * 22, easing: SOFT, fill: "backwards" });
      return span;
    });
    node.replaceChildren(text.slice(0, same), ...tail);
  }

  /* --------------------------------------------------- live theme switcher */

  const themeBar = document.getElementById("themeSwitch");
  const themeButtons = [...document.querySelectorAll("[data-theme-pick]")];

  function applyTheme(name, instant = false) {
    const valid = name === "ice" || name === "rose" ? name : "original";
    document.documentElement.dataset.theme = valid;
    try { localStorage.setItem("downy-site-theme", valid); } catch {}
    let activeBtn = themeButtons[0];
    for (const btn of themeButtons) {
      const active = btn.dataset.themePick === valid;
      btn.setAttribute("aria-pressed", String(active));
      if (active) activeBtn = btn;
    }
    placePill(themeBar, activeBtn, instant);
    drawTrimPreview();
  }

  for (const btn of themeButtons) {
    btn.addEventListener("click", () => applyTheme(btn.dataset.themePick));
  }

  /* ------------------------------------------------- subtle sky parallax */

  if (!reducedMotion.matches) {
    let skyTicking = false;
    window.addEventListener("scroll", () => {
      if (skyTicking) return;
      skyTicking = true;
      requestAnimationFrame(() => {
        const shift = Math.max(-44, -window.scrollY * 0.035);
        document.documentElement.style.setProperty("--sky-shift", `${shift.toFixed(1)}px`);
        skyTicking = false;
      });
    }, { passive: true });
  }

  /* --------------------------------------- shared segmented simulation core */

  function createSegmentedModel(totalMB, laneCount, speedWeights) {
    const segSize = totalMB / laneCount;
    const segments = [];
    for (let i = 0; i < laneCount; i++) {
      const start = i * segSize;
      const end = i === laneCount - 1 ? totalMB : (i + 1) * segSize;
      segments.push({
        id: i + 1,
        lane: i + 1,
        start,
        end,
        pos: start,
        weight: speedWeights[i % speedWeights.length],
        done: false,
        stolenAt: 0,
        retryUntil: 0,
      });
    }
    return {
      totalMB,
      laneCount,
      segments,
      steals: 0,
      lastEvent: "Range requests active, checkpoint saved to disk",
      eventTone: "",
      finishedAt: 0,
    };
  }

  function stepSegmentedModel(model, dtSec, options) {
    const { baseSpeedMBs, speedCapMBs, allowSteal, now } = options;
    const active = model.segments.filter((s) => !s.done && s.retryUntil <= now);
    if (active.length === 0) {
      const anyRetrying = model.segments.some((s) => !s.done && s.retryUntil > now);
      return { speedMBs: 0, allDone: !anyRetrying, stoleNow: false };
    }

    let rawSum = 0;
    const rates = new Map();
    for (const s of active) {
      const wobble = 0.88 + 0.24 * Math.sin(now * 0.0022 + s.id * 1.9);
      const r = (baseSpeedMBs / model.laneCount) * s.weight * wobble;
      rates.set(s, r);
      rawSum += r;
    }

    const scale = speedCapMBs > 0 && rawSum > speedCapMBs ? speedCapMBs / rawSum : 1;
    let totalRate = 0;
    let stoleNow = false;

    for (const s of active) {
      const rate = rates.get(s) * scale;
      totalRate += rate;
      s.pos = Math.min(s.end, s.pos + rate * dtSec);
      if (s.pos >= s.end - 0.01) {
        s.pos = s.end;
        s.done = true;

        if (allowSteal) {
          let largest = null;
          let largestRem = 0;
          for (const cand of model.segments) {
            if (cand.done) continue;
            const rem = cand.end - cand.pos;
            if (rem > largestRem) {
              largestRem = rem;
              largest = cand;
            }
          }
          // Split the back half down to 1 MB per half (exact Downy rule in segmented.js)
          if (largest && largestRem >= Math.max(24, model.totalMB * 0.035)) {
            const splitPoint = largest.pos + largestRem / 2;
            const origEnd = largest.end;
            largest.end = splitPoint;
            const newSeg = {
              id: model.segments.length + 1,
              lane: s.lane,
              start: splitPoint,
              end: origEnd,
              pos: splitPoint,
              weight: s.weight,
              done: false,
              stolenAt: now,
              retryUntil: 0,
            };
            model.segments.push(newSeg);
            model.segments.sort((a, b) => a.start - b.start);
            model.steals++;
            stoleNow = true;
            model.lastEvent = `Lane ${s.lane} finished, split Lane ${largest.lane} at ${formatSize(splitPoint)}`;
            model.eventTone = "steal";
          }
        }
      }
    }

    const allDone = model.segments.every((s) => s.done);
    return { speedMBs: totalRate, allDone, stoleNow };
  }

  function formatSize(mb) {
    if (mb >= 1024) return `${(mb / 1024).toFixed(2)} GB`;
    return `${mb.toFixed(mb < 10 ? 1 : 0)} MB`;
  }

  function renderSegbar(container, model, now, state) {
    container.classList.toggle("paused", state === "paused");
    container.classList.toggle("done", state === "done");

    const count = model.segments.length;
    while (container.children.length > count) {
      container.lastElementChild.remove();
    }
    while (container.children.length < count) {
      const segEl = document.createElement("div");
      segEl.className = "seg";
      segEl.append(document.createElement("b"));
      container.append(segEl);
    }

    for (let i = 0; i < count; i++) {
      const s = model.segments[i];
      const el = container.children[i];
      const leftPct = (s.start / model.totalMB) * 100;
      const widthPct = ((s.end - s.start) / model.totalMB) * 100;
      const fillPct = s.end > s.start ? ((s.pos - s.start) / (s.end - s.start)) * 100 : 100;

      el.style.left = `${leftPct.toFixed(3)}%`;
      el.style.width = `${widthPct.toFixed(3)}%`;
      el.classList.toggle("full", s.done);
      el.classList.toggle("live", !s.done && state === "running" && s.retryUntil <= now);
      el.classList.toggle("retry", !s.done && s.retryUntil > now);
      el.classList.toggle("stolen", s.stolenAt > 0 && now - s.stolenAt < 700);
      el.firstElementChild.style.width = `${Math.min(100, Math.max(0, fillPct)).toFixed(2)}%`;
    }
  }

  /* -------------------------------------------- hero live app simulation */

  const HERO_PRESETS = {
    iso: {
      file: "ubuntu-24.04.2-desktop-amd64.iso",
      totalMB: 2457.6,
      lanes: 8,
      baseSpeed: 112,
      weights: [1.55, 0.42, 1.35, 0.85, 1.48, 0.36, 1.18, 0.92],
      note: "Range requests active, checkpoint saved to disk",
      icon: "file",
    },
    video: {
      file: "Iceland_Drone_4K_HDR (2160p).mp4",
      totalMB: 960,
      lanes: 8,
      baseSpeed: 88,
      weights: [1.4, 0.55, 1.5, 0.45, 1.25, 0.95, 1.35, 0.62],
      note: "HTTP stream segmented by Downy, ready for ffmpeg merge",
      icon: "video",
    },
    zip: {
      file: "sdk-bundle-win64.zip (2 of 5 files)",
      totalMB: 340,
      lanes: 6,
      baseSpeed: 74,
      weights: [1.3, 0.6, 1.45, 0.5, 1.15, 0.9],
      note: "Central directory read, fetching selected byte ranges only",
      icon: "layers",
    },
  };

  const ICON_PATHS = {
    file: '<path d="M15 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V7Z"/><path d="M14 2v4a2 2 0 0 0 2 2h4"/>',
    video: '<path d="m16 13 5.22 3.48a.5.5 0 0 0 .78-.42V7.87a.5.5 0 0 0-.75-.43L16 10.5"/><rect x="2" y="6" width="14" height="12" rx="2"/>',
    layers: '<path d="M12.83 2.18a2 2 0 0 0-1.66 0L2.6 6.08a1 1 0 0 0 0 1.83l8.58 3.91a2 2 0 0 0 1.66 0l8.58-3.9a1 1 0 0 0 0-1.83Z"/><path d="m22 17.65-9.17 4.16a2 2 0 0 1-1.66 0L2 17.65"/><path d="m22 12.65-9.17 4.16a2 2 0 0 1-1.66 0L2 12.65"/>',
    pause: '<rect x="14" y="4" width="4" height="16" rx="1"/><rect x="6" y="4" width="4" height="16" rx="1"/>',
    play: '<path d="M6 4.5v15a1 1 0 0 0 1.5.86l12.4-7.5a1 1 0 0 0 0-1.72L7.5 3.64A1 1 0 0 0 6 4.5Z"/>',
  };

  const heroEl = document.getElementById("heroSim");
  const heroTabsBar = document.getElementById("heroTabs");
  const heroTabBtns = [...document.querySelectorAll("[data-sim-preset]")];
  const heroStatus = document.getElementById("heroStatus");
  const heroStateText = document.getElementById("heroStateText");
  const heroSpeedVal = document.getElementById("heroSpeedVal");
  const heroSubline = document.getElementById("heroSubline");
  const heroSegbar = document.getElementById("heroSegbar");
  const heroLegendLeft = document.getElementById("heroLegendLeft");
  const heroLegendRight = document.getElementById("heroLegendRight");
  const heroFileName = document.getElementById("heroFileName");
  const heroFileIcon = document.getElementById("heroFileIcon");
  const heroPct = document.getElementById("heroPct");
  const heroEventLog = document.getElementById("heroEventLog");
  const heroPauseBtn = document.getElementById("heroPauseBtn");
  const heroPauseText = document.getElementById("heroPauseText");
  const heroPauseIcon = document.getElementById("heroPauseIcon");
  const heroRestartBtn = document.getElementById("heroRestartBtn");
  const speedCapBtns = [...document.querySelectorAll("[data-speed-cap]")];

  let heroPresetKey = "iso";
  let heroSpeedCap = 0;
  let heroPaused = false;
  let heroVisible = true;
  let heroModel = null;

  function initHeroSim(presetKey, seedMidway = false) {
    heroPresetKey = presetKey;
    const preset = HERO_PRESETS[presetKey];
    heroModel = createSegmentedModel(preset.totalMB, preset.lanes, preset.weights);
    heroModel.lastEvent = preset.note;
    heroFileName.textContent = preset.file;
    heroFileIcon.innerHTML = `<svg class="ic" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round">${ICON_PATHS[preset.icon]}</svg>`;

    if (seedMidway) {
      // Advance until at least one uneven lane finishes and triggers a real work-steal split on first paint
      let fakeNow = 1000;
      for (let step = 0; step < 120 && heroModel.steals < 1; step++) {
        fakeNow += 180;
        stepSegmentedModel(heroModel, 0.18, {
          baseSpeedMBs: preset.baseSpeed,
          speedCapMBs: heroSpeedCap,
          allowSteal: true,
          now: fakeNow,
        });
      }
    }
    updateHeroUI(performance.now(), preset.baseSpeed * 0.62);
  }

  function updateHeroUI(now, displaySpeed) {
    const preset = HERO_PRESETS[heroPresetKey];
    const downloaded = heroModel.segments.reduce((acc, s) => acc + (s.pos - s.start), 0);
    const pct = Math.min(100, (downloaded / heroModel.totalMB) * 100);
    const allDone = heroModel.segments.every((s) => s.done);
    const state = allDone ? "done" : heroPaused ? "paused" : "running";

    heroStatus.dataset.state = state;
    renderSegbar(heroSegbar, heroModel, now, state);
    heroSegbar.setAttribute("aria-valuenow", String(Math.round(pct)));

    if (state === "done") {
      heroStateText.textContent = "Finished and verified on disk";
      heroSpeedVal.textContent = "0.0";
      heroSubline.textContent = `${formatSize(heroModel.totalMB)} saved, ${heroModel.steals} work steals completed`;
      heroEventLog.textContent = "Part file renamed into place, all segments complete";
      heroEventLog.className = "app-row-meta is-done";
    } else if (state === "paused") {
      heroStateText.textContent = "Paused, offsets saved to disk";
      heroSpeedVal.textContent = "0.0";
      heroSubline.textContent = `${formatSize(downloaded)} of ${formatSize(heroModel.totalMB)}, ready to resume`;
      heroEventLog.textContent = "All segment offsets written to disk, resumes cleanly after restart";
      heroEventLog.className = "app-row-meta";
    } else {
      const activeCount = heroModel.segments.filter((s) => !s.done).length;
      heroStateText.textContent = `Downloading across ${activeCount} active ${activeCount === 1 ? "lane" : "lanes"}`;
      const speedShown = Math.max(0.4, displaySpeed);
      heroSpeedVal.textContent = speedShown.toFixed(1);
      const remMB = Math.max(0, heroModel.totalMB - downloaded);
      const etaSec = Math.max(1, Math.round(remMB / speedShown));
      heroSubline.textContent = `${formatSize(downloaded)} of ${formatSize(heroModel.totalMB)}, ${etaSec}s left`;
      heroEventLog.textContent = heroModel.lastEvent;
      heroEventLog.className = `app-row-meta ${heroModel.eventTone === "steal" ? "is-steal" : ""}`;
    }

    heroPct.textContent = `${Math.round(pct)}%`;
    const activeLanes = heroModel.segments.filter((s) => !s.done).length;
    heroLegendLeft.textContent = `${heroModel.segments.length} segments (${activeLanes} active)`;
    heroLegendRight.textContent = heroModel.steals === 1 ? "1 work steal" : `${heroModel.steals} work steals`;
  }

  for (const btn of heroTabBtns) {
    btn.addEventListener("click", () => {
      for (const b of heroTabBtns) b.setAttribute("aria-selected", String(b === btn));
      placePill(heroTabsBar, btn);
      heroPaused = false;
      morphText(heroPauseText, "Pause");
      heroPauseIcon.innerHTML = ICON_PATHS.pause;
      initHeroSim(btn.dataset.simPreset, true);
      ensureLoop();
    });
  }

  heroPauseBtn.addEventListener("click", () => {
    const allDone = heroModel.segments.every((s) => s.done);
    if (allDone) {
      heroPaused = false;
      morphText(heroPauseText, "Pause");
      heroPauseIcon.innerHTML = ICON_PATHS.pause;
      initHeroSim(heroPresetKey, false);
      return;
    }
    heroPaused = !heroPaused;
    morphText(heroPauseText, heroPaused ? "Resume" : "Pause");
    heroPauseIcon.innerHTML = heroPaused ? ICON_PATHS.play : ICON_PATHS.pause;
    updateHeroUI(performance.now(), heroPaused ? 0 : HERO_PRESETS[heroPresetKey].baseSpeed * 0.6);
  });

  heroRestartBtn.addEventListener("click", () => {
    heroPaused = false;
    morphText(heroPauseText, "Pause");
    heroPauseIcon.innerHTML = ICON_PATHS.pause;
    initHeroSim(heroPresetKey, false);
  });

  for (const chip of speedCapBtns) {
    chip.addEventListener("click", () => {
      heroSpeedCap = Number(chip.dataset.speedCap);
      for (const c of speedCapBtns) c.setAttribute("aria-pressed", String(c === chip));
      heroModel.lastEvent = heroSpeedCap
        ? `Token bucket capped live at ${heroSpeedCap} MB/s`
        : "Speed cap removed, running at full line rate";
      heroModel.eventTone = "";
      updateHeroUI(performance.now(), heroSpeedCap || HERO_PRESETS[heroPresetKey].baseSpeed * 0.65);
    });
  }

  placePill(heroTabsBar, heroTabBtns[0], true);
  initHeroSim("iso", true);

  /* -------------------------------------- section 1: engine sandbox */

  const engineSection = document.getElementById("engine");
  const engineSegbar = document.getElementById("engineSegbar");
  const engineLanesEl = document.getElementById("engineLanes");
  const engBanner = document.getElementById("engBanner");
  const engModeSteal = document.getElementById("engModeSteal");
  const engModeSingle = document.getElementById("engModeSingle");
  const engTriggerRetry = document.getElementById("engTriggerRetry");
  const engTriggerCrash = document.getElementById("engTriggerCrash");

  let engAllowSteal = true;
  let engSingleMode = false;
  let engVisible = false;
  let engModel = null;
  let engCrashFlashUntil = 0;

  function initEngineSim(seedMidway = false) {
    engCrashFlashUntil = 0;
    const lanes = engSingleMode ? 1 : 8;
    const weights = engSingleMode ? [0.48] : [1.5, 0.35, 1.4, 0.8, 1.35, 0.42, 1.15, 0.9];
    engModel = createSegmentedModel(800, lanes, weights);
    engModel.lastEvent = engSingleMode
      ? "Single HTTP stream (no Range support fallback)"
      : "8 Range workers active, checkpoint written every 1s";
    engModel.eventTone = "";

    if (seedMidway) {
      let fakeNow = 1000;
      for (let i = 0; i < 24; i++) {
        fakeNow += 180;
        stepSegmentedModel(engModel, 0.18, {
          baseSpeedMBs: engSingleMode ? 24 : 58,
          speedCapMBs: 0,
          allowSteal: engAllowSteal && !engSingleMode,
          now: fakeNow,
        });
      }
    }
    renderEngineUI(performance.now());
  }

  function renderEngineUI(now) {
    const allDone = engModel.segments.every((s) => s.done);
    const state = now < engCrashFlashUntil ? "paused" : allDone ? "done" : "running";
    renderSegbar(engineSegbar, engModel, now, state);

    engBanner.textContent = now < engCrashFlashUntil
      ? "Process restarted — reloading saved offsets from disk..."
      : engModel.lastEvent;
    engBanner.className = "engine-status";
    if (now < engCrashFlashUntil) engBanner.classList.add("is-steal");
    else if (engModel.eventTone === "warn") engBanner.classList.add("is-warn");
    else if (engModel.eventTone === "steal") engBanner.classList.add("is-steal");
    else if (allDone) engBanner.classList.add("is-ok");

    // Aggregate latest segment per worker lane
    const byLane = new Map();
    for (const s of engModel.segments) {
      const prev = byLane.get(s.lane);
      if (!prev || (!s.done && prev.done) || s.id > prev.id) {
        byLane.set(s.lane, s);
      }
    }

    const laneCount = engModel.laneCount;
    while (engineLanesEl.children.length > laneCount) engineLanesEl.lastElementChild.remove();
    while (engineLanesEl.children.length < laneCount) {
      const card = document.createElement("div");
      card.className = "lane-item";
      card.innerHTML = '<div class="lane-top"><span class="lane-name"></span><span class="lane-rate mono"></span></div><div class="lane-range mono"></div>';
      engineLanesEl.append(card);
    }

    for (let i = 1; i <= laneCount; i++) {
      const card = engineLanesEl.children[i - 1];
      const s = byLane.get(i);
      if (!s) continue;
      const isRetrying = !s.done && s.retryUntil > now;
      const isStolen = s.stolenAt > 0 && now - s.stolenAt < 1200;

      card.className = "lane-item";
      if (isRetrying) card.classList.add("is-retry");
      else if (isStolen) card.classList.add("is-steal");
      else if (s.done) card.classList.add("is-done");

      card.querySelector(".lane-name").textContent = `Lane ${i}`;
      const rateEl = card.querySelector(".lane-rate");
      if (isRetrying) {
        const waitLeft = Math.max(0.1, (s.retryUntil - now) / 1000).toFixed(1);
        rateEl.textContent = `429 retry ${waitLeft}s`;
      } else if (s.done) {
        rateEl.textContent = "Complete";
      } else if (isStolen) {
        rateEl.textContent = "Stole tail";
      } else {
        const est = ((engSingleMode ? 24 : 58) / laneCount * s.weight).toFixed(1);
        rateEl.textContent = `${est} MB/s`;
      }
      card.querySelector(".lane-range").textContent =
        `${Math.round(s.pos)} / ${Math.round(s.end)} MB (${Math.round(s.start)}-${Math.round(s.end)})`;
    }
  }

  engModeSteal.addEventListener("click", () => {
    engSingleMode = false;
    engAllowSteal = true;
    engModeSteal.setAttribute("aria-pressed", "true");
    engModeSingle.setAttribute("aria-pressed", "false");
    initEngineSim(false);
  });

  engModeSingle.addEventListener("click", () => {
    engSingleMode = true;
    engAllowSteal = false;
    engModeSteal.setAttribute("aria-pressed", "false");
    engModeSingle.setAttribute("aria-pressed", "true");
    initEngineSim(false);
  });

  // With reduced motion no loop runs, so the end of a simulated fault needs its own render.
  const endFault = (ms) => setTimeout(() => renderEngineUI(performance.now()), ms);

  engTriggerRetry.addEventListener("click", () => {
    const now = performance.now();
    const target = engModel.segments.find((s) => !s.done && s.lane === 5) || engModel.segments.find((s) => !s.done);
    if (!target) {
      initEngineSim(true);
      return;
    }
    target.retryUntil = now + 2600;
    engModel.lastEvent = `Lane ${target.lane} got HTTP 429 — backing off before retrying from ${Math.round(target.pos)} MB`;
    engModel.eventTone = "warn";
    renderEngineUI(now);
    endFault(2600);
  });

  engTriggerCrash.addEventListener("click", () => {
    const now = performance.now();
    const saved = engModel.segments.reduce((sum, s) => sum + (s.pos - s.start), 0);
    if (saved >= engModel.totalMB - 5) {
      initEngineSim(true);
      return;
    }
    engCrashFlashUntil = now + 1150;
    engModel.lastEvent = `Resumed all lanes at ${formatSize(saved)} from 1s disk checkpoint`;
    engModel.eventTone = "steal";
    renderEngineUI(now);
    endFault(1150);
  });

  initEngineSim(true);

  /* ---------------------------------------------- unified animation loop */

  let rafId = 0;
  let lastFrame = performance.now();
  let lastHeroTextAt = 0;

  function shouldRunLoop() {
    if (reducedMotion.matches || document.hidden) return false;
    return (heroVisible && !heroPaused) || engVisible;
  }

  function ensureLoop() {
    if (rafId || !shouldRunLoop()) return;
    lastFrame = performance.now();
    rafId = requestAnimationFrame(tick);
  }

  if ("IntersectionObserver" in window) {
    const io = new IntersectionObserver((entries) => {
      for (const entry of entries) {
        if (entry.target === heroEl) heroVisible = entry.isIntersecting;
        if (entry.target === engineSection) engVisible = entry.isIntersecting;
      }
      ensureLoop();
    }, { threshold: 0.08 });
    io.observe(heroEl);
    io.observe(engineSection);
  }

  document.addEventListener("visibilitychange", () => {
    if (!document.hidden) ensureLoop();
  });

  heroPauseBtn.addEventListener("click", () => ensureLoop());
  heroRestartBtn.addEventListener("click", () => ensureLoop());

  function tick(now) {
    rafId = 0;
    if (!shouldRunLoop()) return;

    const dt = Math.min(0.06, Math.max(0.004, (now - lastFrame) / 1000));
    lastFrame = now;

    if (heroVisible && !heroPaused) {
      const preset = HERO_PRESETS[heroPresetKey];
      const allDone = heroModel.segments.every((s) => s.done);
      if (allDone) {
        if (!heroModel.finishedAt) heroModel.finishedAt = now;
        if (now - heroModel.finishedAt > 3600) {
          initHeroSim(heroPresetKey, false);
        }
      } else {
        const res = stepSegmentedModel(heroModel, dt, {
          baseSpeedMBs: preset.baseSpeed,
          speedCapMBs: heroSpeedCap,
          allowSteal: true,
          now,
        });
        if (res.stoleNow || res.allDone || now - lastHeroTextAt > 110) {
          lastHeroTextAt = now;
          updateHeroUI(now, res.speedMBs);
        } else {
          renderSegbar(heroSegbar, heroModel, now, "running");
        }
      }
    }

    if (engVisible && now >= engCrashFlashUntil) {
      const allDone = engModel.segments.every((s) => s.done);
      if (allDone) {
        if (!engModel.finishedAt) engModel.finishedAt = now;
        if (now - engModel.finishedAt > 3400) {
          initEngineSim(false);
        }
      } else {
        stepSegmentedModel(engModel, dt, {
          baseSpeedMBs: engSingleMode ? 24 : 58,
          speedCapMBs: 0,
          allowSteal: engAllowSteal && !engSingleMode,
          now,
        });
        renderEngineUI(now);
      }
    }

    ensureLoop();
  }

  ensureLoop();

  /* -------------------------------------------- 3-mode feature workbench */

  const wbTabsBar = document.getElementById("wbTabs");
  const wbTabs = [...document.querySelectorAll(".wb-tab")];
  const wbPanels = [...document.querySelectorAll(".wb-panel")];

  function activateWorkbench(key, instant = false) {
    let activeTab = wbTabs[0];
    for (const tab of wbTabs) {
      const selected = tab.dataset.wb === key;
      tab.setAttribute("aria-selected", String(selected));
      tab.tabIndex = selected ? 0 : -1;
      if (selected) activeTab = tab;
    }
    for (const panel of wbPanels) {
      panel.hidden = panel.id !== `panel-${key}`;
    }
    placePill(wbTabsBar, activeTab, instant);
    if (key === "trim") drawTrimPreview();
  }

  for (let i = 0; i < wbTabs.length; i++) {
    wbTabs[i].addEventListener("click", () => activateWorkbench(wbTabs[i].dataset.wb));
    wbTabs[i].addEventListener("keydown", (e) => {
      if (e.key !== "ArrowLeft" && e.key !== "ArrowRight") return;
      e.preventDefault();
      const next = (i + (e.key === "ArrowRight" ? 1 : -1) + wbTabs.length) % wbTabs.length;
      wbTabs[next].focus();
      activateWorkbench(wbTabs[next].dataset.wb);
    });
  }

  /* -- Trim & subtitles interactive scrubber -- */
  const TOTAL_VID_SEC = 600;
  const TOTAL_VID_MB = 312.0;
  let trimStart = 70;
  let trimEnd = 200;
  let trimSubMode = "embed";

  const filmstrip = document.getElementById("filmstrip");
  const trimShadeL = document.getElementById("trimShadeL");
  const trimShadeR = document.getElementById("trimShadeR");
  const trimWindow = document.getElementById("trimWindow");
  const trimHandleL = document.getElementById("trimHandleL");
  const trimHandleR = document.getElementById("trimHandleR");
  const trimTimecode = document.getElementById("trimTimecode");
  const trimFilename = document.getElementById("trimFilename");
  const trimBytes = document.getElementById("trimBytes");
  const trimSubBadge = document.getElementById("trimSubBadge");
  const trimCanvas = document.getElementById("trimCanvas");
  const subToggleBtns = [...document.querySelectorAll("[data-sub-mode]")];

  function fmtClock(sec) {
    const m = Math.floor(sec / 60);
    const s = Math.floor(sec % 60);
    return `${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}`;
  }

  function fmtFileClock(sec) {
    const m = Math.floor(sec / 60);
    const s = Math.floor(sec % 60);
    return `${m}m${String(s).padStart(2, "0")}s`;
  }

  function drawTrimPreview() {
    if (!trimCanvas) return;
    const ctx = trimCanvas.getContext("2d");
    if (!ctx) return;
    const dpr = Math.min(2, window.devicePixelRatio || 1);
    const cssW = trimCanvas.clientWidth || 480;
    const cssH = trimCanvas.clientHeight || 220;
    const targetW = Math.round(cssW * dpr);
    const targetH = Math.round(cssH * dpr);
    if (trimCanvas.width !== targetW || trimCanvas.height !== targetH) {
      trimCanvas.width = targetW;
      trimCanvas.height = targetH;
    }
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    const w = cssW;
    const h = cssH;
    const styles = getComputedStyle(document.documentElement);
    const accent = styles.getPropertyValue("--accent").trim() || "#8a7fe8";
    const accent2 = styles.getPropertyValue("--accent-2").trim() || "#6f8cff";
    const accentHi = styles.getPropertyValue("--accent-hi").trim() || "#b4aaff";
    const surface = styles.getPropertyValue("--surface-deep").trim() || "#07061a";

    ctx.fillStyle = surface;
    ctx.fillRect(0, 0, w, h);

    // Subtle synthetic audio/scene waveform bars representing video timeline & keyframes
    const bars = 48;
    const step = w / bars;
    const startRatio = trimStart / TOTAL_VID_SEC;
    const endRatio = trimEnd / TOTAL_VID_SEC;

    for (let i = 0; i < bars; i++) {
      const r = i / bars;
      const inRange = r >= startRatio && r <= endRatio;
      const amp = 0.25 + 0.62 * Math.abs(Math.sin(i * 0.45 + 1.1) * Math.cos(i * 0.21));
      const bh = amp * (h * 0.52);
      const x = i * step + 2;
      const y = h * 0.54 - bh / 2;
      ctx.fillStyle = inRange ? (i % 2 === 0 ? accent : accent2) : "rgba(255,255,255,0.12)";
      ctx.fillRect(x, y, Math.max(2, step - 4), bh);
    }

    // Highlight active start/end keyframe markers
    ctx.fillStyle = accentHi;
    ctx.fillRect(Math.round(startRatio * w), 16, 2, h - 32);
    ctx.fillRect(Math.round(endRatio * w), 16, 2, h - 32);
  }

  function renderTrimUI() {
    const lPct = (trimStart / TOTAL_VID_SEC) * 100;
    const rPct = (trimEnd / TOTAL_VID_SEC) * 100;
    trimShadeL.style.width = `${lPct}%`;
    trimShadeR.style.width = `${100 - rPct}%`;
    trimWindow.style.left = `${lPct}%`;
    trimWindow.style.width = `${rPct - lPct}%`;

    trimHandleL.setAttribute("aria-valuenow", String(Math.round(trimStart)));
    trimHandleR.setAttribute("aria-valuenow", String(Math.round(trimEnd)));

    trimTimecode.textContent = `${fmtClock(trimStart)} to ${fmtClock(trimEnd)}`;
    const baseName = `Studio_Session_Live (1080p, ${fmtFileClock(trimStart)}-${fmtFileClock(trimEnd)})`;
    trimFilename.textContent = trimSubMode === "srt" ? `${baseName}.mp4 + .en.srt` : `${baseName}.mp4`;
    trimSubBadge.textContent = trimSubMode === "srt"
      ? "Saving trimmed .en.srt beside video"
      : "EN soft subtitle embedded in MP4";

    const ratio = (trimEnd - trimStart) / TOTAL_VID_SEC;
    const fetched = Math.max(4.2, TOTAL_VID_MB * ratio);
    trimBytes.textContent = `${fetched.toFixed(1)} MB of ${TOTAL_VID_MB.toFixed(1)} MB (${(ratio * 100).toFixed(1)}%)`;
    drawTrimPreview();
  }

  let dragMode = null;
  let dragOriginX = 0;
  let dragInitStart = 0;
  let dragInitEnd = 0;

  function beginDrag(mode, e) {
    dragMode = mode;
    dragOriginX = e.clientX;
    dragInitStart = trimStart;
    dragInitEnd = trimEnd;
    e.currentTarget.setPointerCapture?.(e.pointerId);
    e.stopPropagation();
  }

  trimHandleL.addEventListener("pointerdown", (e) => beginDrag("left", e));
  trimHandleR.addEventListener("pointerdown", (e) => beginDrag("right", e));
  trimWindow.addEventListener("pointerdown", (e) => {
    if (e.target === trimHandleL || e.target === trimHandleR) return;
    beginDrag("move", e);
  });

  window.addEventListener("pointermove", (e) => {
    if (!dragMode) return;
    const rect = filmstrip.getBoundingClientRect();
    const deltaSec = ((e.clientX - dragOriginX) / rect.width) * TOTAL_VID_SEC;
    const minSpan = 20;

    if (dragMode === "left") {
      trimStart = Math.max(0, Math.min(dragInitEnd - minSpan, Math.round(dragInitStart + deltaSec)));
    } else if (dragMode === "right") {
      trimEnd = Math.min(TOTAL_VID_SEC, Math.max(dragInitStart + minSpan, Math.round(dragInitEnd + deltaSec)));
    } else if (dragMode === "move") {
      const span = dragInitEnd - dragInitStart;
      const nextStart = Math.max(0, Math.min(TOTAL_VID_SEC - span, Math.round(dragInitStart + deltaSec)));
      trimStart = nextStart;
      trimEnd = nextStart + span;
    }
    renderTrimUI();
  });

  window.addEventListener("pointerup", () => { dragMode = null; });
  window.addEventListener("pointercancel", () => { dragMode = null; });

  function handleTrimKey(which, e) {
    if (e.key !== "ArrowLeft" && e.key !== "ArrowRight") return;
    e.preventDefault();
    const step = (e.shiftKey ? 10 : 1) * (e.key === "ArrowRight" ? 1 : -1);
    if (which === "left") {
      trimStart = Math.max(0, Math.min(trimEnd - 20, trimStart + step));
    } else {
      trimEnd = Math.min(TOTAL_VID_SEC, Math.max(trimStart + 20, trimEnd + step));
    }
    renderTrimUI();
  }

  trimHandleL.addEventListener("keydown", (e) => handleTrimKey("left", e));
  trimHandleR.addEventListener("keydown", (e) => handleTrimKey("right", e));

  for (const btn of subToggleBtns) {
    btn.addEventListener("click", () => {
      trimSubMode = btn.dataset.subMode;
      for (const b of subToggleBtns) b.setAttribute("aria-pressed", String(b === btn));
      renderTrimUI();
    });
  }

  renderTrimUI();

  /* -- Selective ZIP interactive tree -- */
  const ZIP_ENTRIES = [
    { name: "render-tool.exe", sizeMB: 24.8, flex: 12 },
    { name: "changelog.md", sizeMB: 0.4, flex: 4 },
    { name: "debug-pdb-pack.bin", sizeMB: 1146.9, flex: 46 },
    { name: "raw-4k-footage.mov", sizeMB: 584.0, flex: 26 },
    { name: "language-packs.dat", sizeMB: 110.8, flex: 12 },
  ];
  const ZIP_TOTAL_MB = ZIP_ENTRIES.reduce((sum, e) => sum + e.sizeMB, 0);

  const zipChecks = [...document.querySelectorAll("[data-zip-idx]")];
  const zipMap = document.getElementById("zipMap");
  const zipTransfer = document.getElementById("zipTransfer");
  const zipDest = document.getElementById("zipDest");
  const zipCrcStatus = document.getElementById("zipCrcStatus");
  const zipTotalLabel = document.getElementById("zipTotalLabel");
  if (zipTotalLabel) zipTotalLabel.textContent = `${formatSize(ZIP_TOTAL_MB)} archive (illustrative)`;

  function renderZipUI() {
    zipMap.innerHTML = "";
    let pickedMB = 0;
    const picked = [];

    ZIP_ENTRIES.forEach((entry, idx) => {
      const checked = zipChecks[idx]?.checked;
      const slice = document.createElement("span");
      slice.className = `zip-slice${checked ? " is-selected" : ""}`;
      slice.style.flex = String(entry.flex);
      zipMap.append(slice);
      if (checked) {
        pickedMB += entry.sizeMB;
        picked.push(entry);
      }
    });

    // Central directory tail slice (always read first via Range request)
    const cdSlice = document.createElement("span");
    cdSlice.className = "zip-slice is-central";
    zipMap.append(cdSlice);

    if (picked.length === 0) {
      zipTransfer.textContent = "0.0 MB selected (central directory read only)";
      zipDest.textContent = "Pick at least one file to download";
      zipCrcStatus.textContent = "Central directory parsed";
      return;
    }

    const pct = (pickedMB / ZIP_TOTAL_MB) * 100;
    zipTransfer.textContent = `${formatSize(pickedMB)} of ${formatSize(ZIP_TOTAL_MB)} (${pct.toFixed(1)}%)`;
    zipDest.textContent = picked.length === 1
      ? `Downloads\\${picked[0].name}`
      : "Downloads\\sdk-bundle-win64\\";
    zipCrcStatus.textContent = `${picked.length} ${picked.length === 1 ? "entry" : "entries"} verified by size + CRC32`;
  }

  for (const cb of zipChecks) {
    cb.addEventListener("change", renderZipUI);
  }
  renderZipUI();

  /* -- Chrome & folder sorting interactive tree -- */
  const SORT_NOTES = {
    chrome: "Hands over from Chrome with page cookies and referrer via 127.0.0.1:9614 using a local token. Blob, data, and POST downloads finish in Chrome and move straight into Finished.",
    yt1080: "Uses yt-dlp only to read formats without sending YouTube cookies, downloads HTTP streams via Downy's segmented engine, and merges video + audio with ffmpeg.",
    ytmp3: "Extracts audio and converts to MP3 or M4A with ffmpeg, landing cleanly inside YouTube\\MP3 or YouTube\\M4A.",
    playlist: "Lists all items in one flat-playlist call (~3 s for 180 videos), runs them sequentially as a single batch, and keeps them together in a named folder under the chosen quality.",
    vimeo: "Shows the 'Download this video' overlay on Vimeo, Reddit, X, Dailymotion, and other yt-dlp sites with site cookies passed when sign-in is required.",
  };

  const sortBtns = [...document.querySelectorAll("[data-sort]")];
  const treeRows = [...document.querySelectorAll("[data-tree-key]")];
  const sortExplain = document.getElementById("sortExplain");

  function setSortExample(key) {
    for (const btn of sortBtns) btn.setAttribute("aria-pressed", String(btn.dataset.sort === key));
    for (const row of treeRows) row.classList.toggle("is-active", row.dataset.treeKey === key);
    sortExplain.textContent = SORT_NOTES[key] || SORT_NOTES.chrome;
  }

  for (const btn of sortBtns) {
    btn.addEventListener("click", () => setSortExample(btn.dataset.sort));
  }
  setSortExample("chrome");

  /* -------------------------------------------- 7-step setup walkthrough */

  const SETUP_CLIPS = [
    {
      src: "assets/setup/download.webp",
      alt: "Downloading the installer from GitHub and getting past SmartScreen",
      caption: "Downloading the installer from GitHub and clicking More info then Run anyway on Windows SmartScreen.",
    },
    {
      src: "assets/setup/install.webp",
      alt: "Running the Downy NSIS Windows installer",
      caption: "Installing Downy and leaving Run Downy checked at Finish.",
    },
    {
      src: "assets/setup/first-start.webp",
      alt: "Picking the download folder and installing yt-dlp, ffmpeg, and Deno with winget",
      caption: "Choosing the download folder and installing yt-dlp, ffmpeg, and Deno automatically with winget.",
    },
    {
      src: "assets/setup/chrome-extensions.webp",
      alt: "Opening chrome://extensions and turning on Developer mode",
      caption: "Opening chrome://extensions from Downy and enabling Developer mode in the top right.",
    },
    {
      src: "assets/setup/load-unpacked.webp",
      alt: "Copying Downy's extension folder and loading it unpacked in Chrome",
      caption: "Copying Downy's managed extension folder path and loading it via Load unpacked.",
    },
    {
      src: "assets/setup/connected.webp",
      alt: "The extension status indicator turning green inside Downy",
      caption: "Downy confirms the tokenized Chrome extension is connected and turns the status green.",
    },
    {
      src: "assets/setup/try-it.webp",
      alt: "Clicking the Download this video button on YouTube",
      caption: "Hovering a YouTube player reveals Downy's Download this video quality menu.",
    },
  ];

  const stepBtns = [...document.querySelectorAll(".step-btn")];
  const viewerImg = document.getElementById("viewerImg");
  const viewerCaption = document.getElementById("viewerCaption");
  const viewerStepLabel = document.getElementById("viewerStepLabel");
  const stepPrev = document.getElementById("stepPrev");
  const stepNext = document.getElementById("stepNext");
  let activeStep = 0;
  let swapTimer = 0;

  function showStep(index) {
    activeStep = (index + SETUP_CLIPS.length) % SETUP_CLIPS.length;
    const clip = SETUP_CLIPS[activeStep];

    for (let i = 0; i < stepBtns.length; i++) {
      if (i === activeStep) stepBtns[i].setAttribute("aria-current", "step");
      else stepBtns[i].removeAttribute("aria-current");
    }

    viewerStepLabel.textContent = `Step ${activeStep + 1} of ${SETUP_CLIPS.length}`;
    viewerCaption.textContent = clip.caption;

    viewerImg.classList.add("is-swapping");
    clearTimeout(swapTimer);
    swapTimer = setTimeout(() => {
      viewerImg.src = clip.src;
      viewerImg.alt = clip.alt;
      viewerImg.classList.remove("is-swapping");
    }, reducedMotion.matches ? 0 : 120);
  }

  for (let i = 0; i < stepBtns.length; i++) {
    stepBtns[i].addEventListener("click", () => showStep(i));
  }
  stepPrev.addEventListener("click", () => showStep(activeStep - 1));
  stepNext.addEventListener("click", () => showStep(activeStep + 1));

  /* -------------------------------------------- copy build commands */

  const copyBtn = document.getElementById("copyBuildBtn");
  const copyLabel = document.getElementById("copyBuildLabel");
  const buildCommands = document.getElementById("buildCommands");
  let copyTimer = 0;

  copyBtn.addEventListener("click", async () => {
    const text = buildCommands.textContent.trim();
    try {
      await navigator.clipboard.writeText(text);
      morphText(copyLabel, "Copied");
    } catch {
      const range = document.createRange();
      range.selectNodeContents(buildCommands);
      const sel = window.getSelection();
      sel?.removeAllRanges();
      sel?.addRange(range);
      morphText(copyLabel, "Selected");
    }
    clearTimeout(copyTimer);
    copyTimer = setTimeout(() => morphText(copyLabel, "Copy"), 1800);
  });

  /* -------------------------------------- live latest GitHub release lookup */

  async function hydrateLatestRelease() {
    const versionEl = document.getElementById("releaseVersion");
    const heroBtn = document.getElementById("heroDownloadBtn");
    const heroLabel = document.getElementById("heroDownloadLabel");
    const footerBtn = document.getElementById("footerDownloadBtn");
    const footerLabel = document.getElementById("footerDownloadLabel");

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 5000);

    try {
      const res = await fetch("https://api.github.com/repos/konik-yt/downy/releases/latest", {
        headers: { Accept: "application/vnd.github+json" },
        signal: controller.signal,
      });
      if (!res.ok) return;
      const data = await res.json();
      const tag = typeof data.tag_name === "string" ? data.tag_name : "";
      if (tag && versionEl) versionEl.textContent = tag;

      const exe = Array.isArray(data.assets)
        ? data.assets.find((a) => typeof a.name === "string" && a.name.endsWith(".exe"))
        : null;

      if (exe && typeof exe.browser_download_url === "string") {
        heroBtn.href = exe.browser_download_url;
        footerBtn.href = exe.browser_download_url;
        if (tag) {
          heroLabel.textContent = `Download ${tag} for Windows`;
          footerLabel.textContent = `Download ${exe.name}`;
        }
      }
    } catch {
      // Offline or GitHub API rate-limited: fallback hrefs stay valid
    } finally {
      clearTimeout(timer);
    }
  }

  let savedTheme = "original";
  try { savedTheme = localStorage.getItem("downy-site-theme") || "original"; } catch {}
  applyTheme(savedTheme, true);
  activateWorkbench("trim", true);

  hydrateLatestRelease();

  /* ----------------- reposition pills when the tabs change size */

  function replacePills() {
    const activeTheme = themeButtons.find((b) => b.getAttribute("aria-pressed") === "true");
    const activeHero = heroTabBtns.find((b) => b.getAttribute("aria-selected") === "true");
    const activeWb = wbTabs.find((b) => b.getAttribute("aria-selected") === "true");
    placePill(themeBar, activeTheme, true);
    placePill(heroTabsBar, activeHero, true);
    placePill(wbTabsBar, activeWb, true);
  }
  window.addEventListener("resize", replacePills);
  document.fonts.addEventListener("loadingdone", replacePills);
})();
