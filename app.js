"use strict";
// 레시피와 음성 문장은 모두 recipes.json 에 있다. 원두를 더할 때 이 파일은 고치지 않는다.

const $ = (id) => document.getElementById(id);
const LEAD = 3;        // 시작 전 카운트다운(초)
const PREP = 5;        // 붓기 몇 초 전에 예고하는지
const SPEEDS = [1, 2, 4];
const C = 180;         // SVG 중심

const mmss = (t) => {
  const s = t < 0 ? Math.ceil(-t) : Math.floor(t + 1e-6);
  return `${t < 0 ? "-" : ""}${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
};
const store = {
  read(key) { return localStorage.getItem("coffee-" + key); },
  write(key, value) { localStorage.setItem("coffee-" + key, JSON.stringify(value)); },
  // 전부 지우거나, 하나라도 못 지우면 되돌리고 오류를 낸다. 같은 주소를 쓰는 다른 페이지의 키는 건드리지 않는다.
  remove(keys) {
    const before = keys.map((key) => this.read(key));
    try {
      for (const key of keys) localStorage.removeItem("coffee-" + key);
      if (keys.some((key) => this.read(key) !== null)) throw new Error("저장된 값이 남아 있습니다.");
    } catch (error) {
      keys.forEach((key, i) => {
        try { if (before[i] !== null) localStorage.setItem("coffee-" + key, before[i]); } catch { /* 되돌리지 못해도 실패로 알린다 */ }
      });
      throw error;
    }
  },
  get(key) { try { return JSON.parse(this.read(key)); } catch { return null; } },
  set(key, value) { try { this.write(key, value); } catch { /* 기존 설정은 저장이 막혀도 쓸 수 있게 한다 */ } },
};

function changeStorage(key, action, onError) {
  if (navigator.locks) return navigator.locks.request(`coffee-${key}`, action).catch(onError);
  try { return action(); } catch (error) { onError(error); }
}

let data, plan;                      // plan: 고른 원두·온도·잔 수를 합친 추출 계획
let state = "loading";               // loading → ready → starting → running ⇄ paused → done
let time = -LEAD, speed = 1, lastTick = 0;
let run = 0;                         // 시작을 준비하는 사이 그만두면 값이 바뀌어, 늦게 끝난 준비가 추출을 시작하지 못한다
let leaving = 0;                     // "← 설정"을 한 번 눌러 확인을 기다리는 타이머
let nextCue = 0;                     // plan.cues 에서 아직 지나가지 않은 첫 안내

// ── 추출 계획 ─────────────────────────────────────────────

function buildPlan(beanId, tempId, sizeId) {
  const bean = data.beans.find((b) => b.id === beanId);
  const key = `${sizeId}_${tempId}`;
  const profile = data.profiles[key], setting = bean.settings[key];
  let from = 0;
  const steps = profile.steps.map((step) => {
    const made = { ...step, end: step.end ?? setting.finish, from, to: step.to ?? from };
    from = made.to;
    return made;
  });
  const cues = [{ at: -LEAD, clip: "countdown" }];
  for (const step of steps) {
    cues.push({ at: step.start, clip: step.clip });
    if (step.prep) cues.push({ at: step.end - PREP, clip: step.prep });
  }
  cues.push({ at: setting.finish, clip: profile.finishClip });
  return { bean, key, profile, setting, steps, cues, finish: setting.finish };
}

// ── 소리 ──────────────────────────────────────────────────

const sound = {
  ctx: null, files: {}, buffers: {}, playing: null, broken: new Set(),

  // 파일은 고르는 순간 미리 받아 두고, 풀기(decode)는 시작 버튼을 누른 뒤에 한다.
  prefetch(names) {
    for (const name of names) {
      this.files[name] ??= fetch(`audio/${name}.mp3`)
        .then((r) => { if (!r.ok) throw new Error(r.status); return r.arrayBuffer(); })
        .catch(() => { delete this.files[name]; return null; });
    }
  },
  // 휴대폰은 버튼을 누른 그 순간에만 소리를 허용한다. 반드시 클릭 안에서 바로 부른다.
  unlock() {
    const Context = window.AudioContext || window.webkitAudioContext;
    if (Context) {
      this.ctx ??= new Context();
      this.ctx.resume().catch(() => {});
    }
    if (window.speechSynthesis && !this.spoken) {
      const silent = new SpeechSynthesisUtterance(" ");
      silent.volume = 0;
      speechSynthesis.speak(silent);
      this.spoken = true;
    }
  },
  async decode(names) {
    this.prefetch(names);
    await Promise.all(names.map(async (name) => {
      if (this.buffers[name]) return;
      try {
        const bytes = await this.files[name];
        this.buffers[name] = await this.ctx.decodeAudioData(bytes.slice(0));
        this.broken.delete(name);
      } catch { this.broken.add(name); }
      notes();   // 시작을 기다리는 2초가 지난 뒤에 끝나도 안내문을 맞춘다
    }));
  },
  say(name) {
    if (!$("voice").checked) return;
    this.stop();
    let engine = "none";
    if (this.buffers[name] && this.ctx?.state === "running") {
      const node = this.ctx.createBufferSource();
      node.buffer = this.buffers[name];
      node.connect(this.ctx.destination);
      node.start();
      this.playing = node;
      engine = "mp3";
    } else if (window.speechSynthesis) {
      const talk = new SpeechSynthesisUtterance(data.voice[name]);
      talk.lang = "ko-KR";
      talk.rate = 1.1;
      speechSynthesis.speak(talk);
      engine = "speech";
    }
    window.dispatchEvent(new CustomEvent("coffee:cue", { detail: { name, engine, time } }));
  },
  stop() {
    try { this.playing?.stop(); } catch { /* 이미 끝난 소리 */ }
    this.playing = null;
    window.speechSynthesis?.cancel();
  },
  tick(last) {
    if (!$("beep").checked || this.ctx?.state !== "running") return;
    const now = this.ctx.currentTime, tone = this.ctx.createOscillator(), gain = this.ctx.createGain();
    tone.frequency.value = last ? 1320 : 880;
    gain.gain.setValueAtTime(0.12, now);
    gain.gain.exponentialRampToValueAtTime(0.001, now + (last ? 0.25 : 0.09));
    tone.connect(gain).connect(this.ctx.destination);
    tone.start(now);
    tone.stop(now + 0.3);
    window.dispatchEvent(new CustomEvent("coffee:cue", { detail: { name: "tick", engine: "beep", time } }));
  },
};

// ── 화면 꺼짐 방지 ────────────────────────────────────────

let wake = null, wakeRefused = false;
async function keepAwake(on) {
  if (!on) { wake?.release().catch(() => {}); wake = null; return; }
  if (wake && !wake.released) return;
  try {
    const lock = await navigator.wakeLock.request("screen");
    if (state === "running") {
      wake = lock;
      lock.addEventListener("release", notes);        // 시스템이 풀어도 초록 점을 끈다
    } else lock.release().catch(() => {});            // 기다리는 사이 멈췄으면 바로 푼다
    wakeRefused = false;
  } catch { wakeRefused = "wakeLock" in navigator; }   // 배터리 절약 등으로 거절됨
  notes();
}

// ── 시간 진행 ─────────────────────────────────────────────

function advance() {
  if (state !== "running") return;
  const now = performance.now(), before = time;
  time = Math.min(plan.finish, time + ((now - lastTick) / 1000) * speed);
  lastTick = now;
  fire(before);
  if (time >= plan.finish) setState("done");
}

function fire(before, inclusive = false) {
  const passed = (at) => (inclusive ? at >= before : at > before) && at <= time;
  // 화면이 가려지면 타이머가 늦게 온다. 밀린 안내는 마지막 것만, 8초 안이면 늦게라도 말한다.
  // time 은 finish 를 넘지 않으므로 완료 안내는 아무리 늦어도 나온다.
  let cue = null;
  while (nextCue < plan.cues.length && plan.cues[nextCue].at <= time) cue = plan.cues[nextCue++];
  if (cue && time - cue.at < 8 * speed) sound.say(cue.clip);
  for (let at = -LEAD; at <= 0; at++) if (passed(at) && time - at < 0.4 * speed) sound.tick(at === 0);
}

// 누른 그 순간 소리를 풀고 화면을 바꾼다. 처음 시작과 "다시 추출하기"가 같이 쓴다.
async function start() {
  if (!plan || (state !== "ready" && state !== "done")) return;
  const mine = ++run;
  sound.stop();
  try { sound.unlock(); } catch { /* 소리를 준비하지 못해도 타이머는 시작한다 */ }
  time = -LEAD;
  nextCue = 0;
  setState("starting");
  setView("brew");
  try {
    if (sound.ctx) {
      const names = plan.cues.map((c) => c.clip);
      await Promise.race([
        Promise.all([sound.ctx.resume().catch(() => {}), sound.decode(names)]),
        new Promise((done) => setTimeout(done, 2000)),   // 느리면 기다리지 않고 브라우저 음성으로 대신한다
      ]);
    }
  } catch { /* 위와 같다 */ }
  if (mine !== run) return;                              // 기다리는 사이 초기화하거나 설정으로 돌아갔다
  lastTick = performance.now();
  setState("running");
  fire(-LEAD, true);
}

function togglePause() {
  if (state === "running") {
    advance();
    if (state !== "running") return;
    setState("paused");
    sound.ctx?.suspend().catch(() => {});   // 말하던 중이면 그 자리에서 멈췄다가 이어서 말한다
    window.speechSynthesis?.cancel();
  } else if (state === "paused") {
    sound.ctx?.resume().catch(() => {});
    lastTick = performance.now();
    setState("running");
  }
}

function reset() {
  run++;
  sound.stop();
  time = -LEAD;
  setState("ready");
}

function setSpeed(value) {
  speed = value;
  $("speed").textContent = `${value}x`;
  $("speed").classList.toggle("on", value !== 1);
}

function toSetup() {
  reset();
  setSpeed(1);                              // 시험용 배속이 다음 추출에 남지 않게 한다
  setView("setup");
  if (beansChanged) {
    beansChanged = false;
    refreshBeans(loadBeans(), picked("bean"));
  }
  if (gearChanged) {
    gearChanged = false;
    syncGear();
  }
}

// 붓는 중에 잘못 눌러 끝나지 않게, 진행 중일 때만 한 번 더 누르게 한다. 타이머와 음성은 그동안 계속된다.
function back() {
  if (state !== "running" || time < 0 || leaving) return toSetup();
  leaving = setTimeout(stay, 3000);
  $("back").textContent = "중단할까요?";
  $("back").classList.add("ask");
}
function stay() {
  clearTimeout(leaving);
  leaving = 0;
  $("back").textContent = "← 설정";
  $("back").classList.remove("ask");
}

function mainAction() {
  if (state === "running" || state === "paused") togglePause(); else start();
}

function setView(name) {
  document.body.dataset.view = name;
  window.scrollTo(0, 0);
  $(name).focus({ preventScroll: true });   // 숨은 버튼에 초점이 남지 않게 한다
}

function setState(next) {
  state = next;
  document.body.dataset.state = next;
  stay();
  $("start").disabled = next !== "ready";
  $("mainAction").textContent = { paused: "재개", done: "다시 추출하기", ready: "▶\uFE0E 추출 시작" }[next] ?? "일시정지";
  $("mainAction").disabled = next === "starting";
  $("reset").textContent = next === "done" || next === "ready" ? "설정으로" : "초기화";
  for (const input of $("pickers").querySelectorAll("input")) input.disabled = next !== "ready";
  keepAwake(next === "running");
  notes();
  render();
}

function notes() {
  const lines = [], brief = [];
  if (!("wakeLock" in navigator)) {
    lines.push(window.isSecureContext
      ? "이 브라우저는 화면 꺼짐 방지를 지원하지 않습니다."
      : "HTTPS 주소로 열어야 추출 중 화면이 꺼지지 않습니다. 지금 주소에서는 휴대폰의 화면 자동 꺼짐 시간을 늘려 주세요.");
  }
  if (wakeRefused) lines.push("화면 꺼짐 방지가 거절되었습니다. 절전 모드를 확인해 주세요.");
  if (lines.length) brief.push("화면이 꺼질 수 있음");
  if (sound.broken.size) {
    lines.push("일부 음성 파일을 불러오지 못해 브라우저 음성으로 대신합니다.");
    brief.push("브라우저 음성으로 대신함");
  }
  set("note", lines.join(" "));
  set("brewNote", brief.join(" · "));      // 추출 화면에서는 한 줄만 쓴다
  $("wakeDot").hidden = !wake || wake.released;
}

// ── 그리기 ────────────────────────────────────────────────

const PHASE = {   // 붓는 범위와 나선 모양
  bloom: { zone: 80, turns: 0.208, radius: (u) => (u < 0.8 ? 10 + (u / 0.8) * 70 : 80 - ((u - 0.8) / 0.2) * 56) },
  p1: { zone: 72, turns: 0.15, radius: (u) => 16 + (0.5 - 0.5 * Math.cos(u * Math.PI * 4)) * 56 },
  p2: { zone: 58, turns: 0.16, radius: (u) => 10 + (0.5 - 0.5 * Math.cos(u * Math.PI * 4)) * 48 },
};
const lerp = (a, b, u) => a + (b - a) * u;

function spout(step, t) {
  const length = step.end - step.start, u = (t - step.start) / length, shape = PHASE[step.phase];
  const angle = -Math.PI / 2 + u * Math.PI * 2 * shape.turns * length, r = shape.radius(u);
  return [C + r * Math.cos(angle), C + r * Math.sin(angle)];
}
function path(step, from, to) {
  if (to - from < 0.05) return "";
  let d = "";
  for (let i = 0; i <= 90; i++) d += (i ? "L" : "M") + spout(step, lerp(from, to, i / 90)).map((v) => v.toFixed(1)).join(" ");
  return d;
}
function liquid(step, u) {   // [수면 반지름, 수면 진하기, 거품 진하기]
  if (!step) return [30, 0, 0];
  const pour = step.kind === "pour", first = step.phase === "bloom";
  if (first) return pour ? [30 + u * 54, 0.3 + u * 0.45, u * 0.7] : [84 - u * 26, 0.75 - u * 0.35, 0.7 + Math.sin(u * Math.PI) * 0.25];
  if (step.phase === "p1") return pour ? [60 + u * 34, 0.45 + u * 0.45, 0.55 - u * 0.2] : [94 - u * 44, 0.9 - u * 0.5, 0.35 - u * 0.15];
  return pour ? [50 + u * 42, 0.4 + u * 0.5, 0.2] : [92 * (1 - u * 0.85), 0.9 * (1 - u), 0.2 * (1 - u)];
}

function drawStatic() {
  const svg = (parent, tag, attrs) => {
    const node = document.createElementNS("http://www.w3.org/2000/svg", tag);
    for (const [k, v] of Object.entries(attrs)) node.setAttribute(k, v);
    parent.append(node);
  };
  const at = (r, a) => `${(C + r * Math.cos(a)).toFixed(1)} ${(C + r * Math.sin(a)).toFixed(1)}`;
  for (let i = 0; i < 12; i++) {
    const a = (i * Math.PI) / 6;
    svg($("ribs"), "path", { d: `M${at(22, a)}Q${at(76, a + 0.22)} ${at(125, a + 0.52)}` });
  }
  let seed = 42;
  const rand = () => (seed = (seed * 1664525 + 1013904223) % 4294967296) / 4294967296;
  const dots = (parent, count, reach, make) => {
    for (let i = 0; i < count; i++) {
      const [cx, cy] = at(Math.sqrt(rand()) * reach, rand() * Math.PI * 2).split(" ");
      svg(parent, "circle", { cx, cy, ...make() });
    }
  };
  dots($("grounds"), 150, 92, () => ({ r: (1.1 + rand() * 1.9).toFixed(1), fill: rand() > 0.5 ? "#2c170b" : "#a16236" }));
  dots($("foam"), 36, 76, () => ({ r: (2 + rand() * 4.5).toFixed(1), fill: "#d69e66", "fill-opacity": (0.28 + rand() * 0.35).toFixed(2), stroke: "#f3d2a2", "stroke-width": 0.6 }));
}

function set(id, text) { const node = $(id); if (node.textContent !== text) node.textContent = text; }

// 말로 하는 붓는 방법. 음성 문장과 같은 표현을 쓴다.
const HOW = { bloom: "넓게 적시며", p1: "중간 나선으로", p2: "중앙에 집중해" };

function guide(index, step, next) {   // [종류, 상태, 할 일, 다음]
  const { steps, finish, profile } = plan;
  if (state === "ready") return ["", "준비", "준비되면 시작하세요", `3초 세고 바로 ${steps[0].to}g ${steps[0].label}`];
  if (state === "done") {
    return ["done", "추출 완료", profile.ice ? "서버를 흔들어 급랭하세요" : "드리퍼를 치워 주세요",
      profile.ice ? "드리퍼를 치우고 얼음컵에 따르기" : `${mmss(finish)} · 총 ${profile.water}g`];
  }
  if (index < 0) return ["", "카운트다운", "저울과 포트를 준비하세요", `곧 ${steps[0].to}g까지 ${steps[0].label}`];
  const length = step.end - step.start;
  if (step.kind === "pour") {
    return ["pour", `붓는 중 · 유속 ${((step.to - step.from) / length).toFixed(1)} g/s`, `${HOW[step.phase]} ${step.to}g까지`,
      `다음: ${mmss(step.end)} 스톱 · ${next.end - next.start}초 물 빠짐 대기`];
  }
  if (step.kind === "rest") {
    return ["rest", `쉬는 시간 · ${length}초 대기`, "잠시 포트를 내려놓으세요", `${mmss(next.start)}에 ${next.label} ${next.to}g까지`];
  }
  return ["rest", "물 빠짐 대기", "물이 다 빠질 때까지 기다리세요", `${mmss(finish)}에 드리퍼 치우기`];
}

function render() {
  if (!plan) return;
  const { steps, finish, profile } = plan;
  const done = state === "done";
  const index = time < 0 ? -1 : done ? steps.length : steps.findIndex((s) => time < s.end);
  const step = steps[Math.min(index, steps.length - 1)];
  const u = step ? Math.min(1, (time - step.start) / (step.end - step.start)) : 0;
  const pouring = !done && step?.kind === "pour";
  const weight = step ? (pouring ? lerp(step.from, step.to, u) : step.to) : 0;

  // 지금 할 일
  const next = steps[index + 1];
  const [kind, chip, title, sub] = guide(index, step, next);
  $("now").dataset.kind = kind;
  set("nowState", state === "paused" ? `멈춤 · ${chip}` : chip);
  set("nowTitle", title);
  set("nowNext", sub);

  // 저울
  set("dTime", state === "ready" ? "0:00" : mmss(time));
  set("dFlow", (pouring ? (step.to - step.from) / (step.end - step.start) : 0).toFixed(1));
  set("dWeight", String(Math.round(weight)));
  set("dTarget", `목표 ${step ? step.to : steps[0].to}g / 총 ${profile.water}g`);
  $("bar").style.transform = `scaleX(${weight / profile.water})`;

  // 단계 표시: 붓기가 끝나면 완료, 쉬는 동안에는 다음 단계를 켠다
  const pills = [...$("strip").children];
  const past = done ? pills.length : steps.filter((s) => s.kind === "pour" && time >= s.end).length;
  pills.forEach((pill, i) => {
    const look = i < past ? "done" : i > past || state === "ready" ? "" : pouring ? "pour" : "rest";
    if (pill.dataset.kind === look) return;
    pill.dataset.kind = look;
    if (look === "pour" || look === "rest") pill.setAttribute("aria-current", "step"); else pill.removeAttribute("aria-current");
  });

  // 드리퍼 위 숫자
  const counting = index < 0 && state !== "ready", waiting = !done && index >= 0 && !pouring;
  $("count").setAttribute("visibility", counting ? "visible" : "hidden");
  if (counting) set("countNum", String(Math.ceil(-time)));
  $("wait").setAttribute("visibility", waiting ? "visible" : "hidden");
  if (waiting) {
    set("waitNum", `${Math.ceil(step.end - time - 1e-6)}s`);
    set("waitLabel", step.kind === "drain" ? "종료까지" : "남은 쉬는 시간");
  }

  // 드리퍼
  const [r, water, foam] = liquid(step, u);
  $("slurry").setAttribute("r", r.toFixed(1));
  $("slurry").setAttribute("opacity", water.toFixed(2));
  $("foam").setAttribute("opacity", foam.toFixed(2));
  const shown = pouring ? step : next?.kind === "pour" ? next : index < 0 ? steps[0] : null;   // 쉬는 동안에는 다음 길을 미리 보여 준다
  $("zone").setAttribute("opacity", shown ? 0.9 : 0);
  if (render.shown !== shown) {
    render.shown = shown;
    $("guide").setAttribute("d", shown ? path(shown, shown.start, shown.end) : "");
    if (shown) $("zone").setAttribute("r", PHASE[shown.phase].zone);
  }
  $("hit").setAttribute("opacity", pouring ? 1 : 0);
  $("trail").setAttribute("d", pouring ? path(step, Math.max(step.start, time - 8), time) : "");
  $("kettle").setAttribute("opacity", pouring ? 1 : 0);
  if (pouring) {
    const move = `translate(${spout(step, time).map((v) => v.toFixed(1)).join(" ")})`;
    $("hit").setAttribute("transform", move);
    $("kettle").setAttribute("transform", move);
    const pulse = (time * 1.8) % 1;
    $("ripple").setAttribute("r", (9 + pulse * 10).toFixed(1));
    $("ripple").setAttribute("opacity", (1 - pulse).toFixed(2));
  }
}

// ── 설정 화면 ─────────────────────────────────────────────

function choices(parent, name, items, chosen, onPick) {
  const box = document.createElement("div"), inputs = [];
  box.className = "choices";
  for (const item of items) {
    const label = document.createElement("label"), input = document.createElement("input"), text = document.createElement("span");
    Object.assign(input, { type: "radio", name, value: item.id, checked: item.id === chosen });
    input.addEventListener("change", onPick);
    label.dataset.id = item.id;
    text.textContent = item.name;
    for (const sub of [item.sub, item.tag]) {
      if (sub) { const small = document.createElement("small"); small.textContent = sub; text.append(small); }
    }
    label.append(input, text);
    box.append(label);
    inputs.push(input);
  }
  parent.append(box);
  return inputs;
}
const picked = (name) => document.querySelector(`input[name=${name}]:checked`)?.value;
const currentPick = () => ({ bean: picked("bean"), temp: picked("temp"), size: picked("size") });

function value(id, text, small) {
  $(id).textContent = text;
  if (small) { const node = document.createElement("small"); node.textContent = small; $(id).append(node); }
}
function list(parent, tag, items) {   // items: [종류, ...칸]
  $(parent).replaceChildren(...items.map(([kind, ...cells]) => {
    const row = document.createElement(tag);
    row.dataset.kind = kind;
    cells.forEach((text, i) => {
      const cell = document.createElement(tag === "tr" ? "td" : i ? "strong" : "span");
      cell.textContent = text;
      if (tag === "tr" && i > 1) cell.className = "num";
      row.append(cell);
    });
    return row;
  }));
}
const sizeName = (size) => size.name.split(" ")[0];   // "소량 1잔" → "소량". 옆에 원두 양을 같이 쓴다

const pickOptions = () => choose(true);

function choose(persist = false) {
  if (state !== "ready" && state !== "loading") return;
  const pick = currentPick();
  $("deleteBean").hidden = !customBeans.some(({ id }) => id === pick.bean);
  if (step) {                               // 처음 설정 중에는 고른 데까지만 저장하고 값은 보여 주지 않는다
    if (persist) savePick(pick);
    return step === "amount" && !pick.bean ? showStep("bean") : renderStep();
  }
  if (persist) store.set(PICK_KEY, pick);
  plan = buildPlan(pick.bean, pick.temp, pick.size);
  const { bean, profile, setting, steps } = plan;
  const pours = steps.filter((s) => s.kind === "pour");
  renderGear(bean, setting);
  value("sTemp", `${setting.temp}℃`);
  value("sCoffee", `${profile.coffee}g`);
  value("sWater", `${profile.water}g`, `유속 ${profile.flow.toFixed(1)} g/s`);
  $("iceBox").hidden = !profile.ice;
  value("sIce", `${profile.ice}g`);
  value("sFinish", mmss(setting.finish), `${basisName(setting.basis)} ${setting.window.map(mmss).join("~")}`);
  $("memo").textContent = pours.map((p) => `${mmss(p.start)} ${p.to}g`).join(" → ");
  $("context").textContent = [bean.name, `${data.temps.find((t) => t.id === pick.temp).name} ${sizeName(data.sizes.find((s) => s.id === pick.size))}`].join(" · ");

  const rows = steps.map((s) => {
    const pour = s.kind === "pour";
    return [s.kind, `${mmss(s.start)}~${mmss(s.end)}`, s.kind === "rest" ? `${s.end - s.start}초 쉬기` : s.label,
      pour ? `+${s.to - s.from}g` : "", `${s.to}g`, pour ? ((s.to - s.from) / (s.end - s.start)).toFixed(1) : ""];
  });
  list("rows", "tr", [...rows, ["done", mmss(setting.finish), "드리퍼 치우기", "", "", ""]]);
  list("strip", "li", [...pours.map((p) => ["", p.phase === "bloom" ? "뜸" : p.label.split(" ")[0], `${p.to}g`]), ["", "종료", mmss(setting.finish)]]);
  sound.prefetch(plan.cues.map((c) => c.clip));
  time = -LEAD;
  render();
}

function setVoice() {   // 설정 화면의 "음성"과 추출 화면의 스피커 버튼은 같은 값이다
  const on = $("voice").checked;
  store.set("voice", on);
  $("mute").textContent = on ? "🔊" : "🔇";
  $("mute").setAttribute("aria-pressed", String(on));
  if (!on) sound.stop();
}

function loop() { advance(); if (state === "running") render(); requestAnimationFrame(loop); }

// ── 내 장비 ───────────────────────────────────────────────

const GRINDERS = [
  { grinder: "타임모어 C5 Pro", aliases: ["Timemore C5 Pro", "Timemore Chestnut C5 Pro"], unit: "클릭", rotation: 48, step: 0.031 },
  { grinder: "코만단테 C40", aliases: ["Comandante C40", "Comandante C40 MK4", "코만단테 C40 MK4"],
    unit: "클릭", step: 0.058, pourOver: [18, 35], minWarning: 18 },
  { grinder: "홀츠클로츠 매버릭 2.0", aliases: ["Holzklotz Maverick 2.0", "Holzklotz Epic Maverick 2.0", "홀츠클로츠 에픽 매버릭 2.0"],
    unit: "클릭", rotation: 60, step: 0.0083, pourOver: [200, 240], minWarning: 100 },
  { grinder: "타임모어 C2", aliases: ["Timemore C2", "Timemore Chestnut C2"],
    unit: "클릭", pourOver: [15, 24], minWarning: 15 },
];
const V60 = "하리오 V60 02 ";
const DRIPPERS = ["플라스틱", "도자기", "유리", "금속"].map((material) => `${V60}${material}`);
const DEFAULT_GEAR = myGearFor(GRINDERS[0].grinder, DRIPPERS[0]);
const GEAR_KEY = "gear";
const GEAR_NAME_LIMIT = 80;
const MAX_GRIND = 1000;
const RESET_FAILED = "저장된 설정을 지우지 못해 다시 설정하지 않았습니다. 브라우저의 저장 공간이나 차단 설정을 확인해 주세요.";
let myGear = null;                   // 고르기 전에는 null. 기본 장비로 대신하지 않는다
let gearStored = false;              // 저장이 막힌 브라우저에서는 myGear 가 있어도 false
let gearChanged = false;             // 추출하는 동안 다른 탭에서 장비가 바뀌었다
let gearFormRaw;

const gearIdentity = (name) => name.normalize().toLowerCase();
const grinderIdentity = (name) => gearIdentity(name).replace(/^timemore c5 pro$/, "타임모어 c5 pro");
const isC5 = ({ grinder }) => grinderIdentity(grinder) === grinderIdentity(DEFAULT_GEAR.grinder);
const sameGrinderName = (a, b) => grinderIdentity(a.grinder) === grinderIdentity(b.grinder);
const sameGrinder = (a, b) => sameGrinderName(a, b) && a.unit === b.unit;
const listedGrinder = ({ grinder }) => findGrinderPreset(grinder)?.grinder ?? grinder;
const matchesMyGrinder = (gear) => sameGrinderName({ grinder: listedGrinder(gear) }, myGear) && (!myGear.unit || gear.unit === myGear.unit);
const sameDripper = (a, b) => gearIdentity(a.dripper) === gearIdentity(b.dripper);
const sameGear = (a, b) => sameGrinder(a, b) && sameDripper(a, b);
const gearLabel = ({ grinder, dripper }) => `${grinder} · ${dripper}`;
const grinderPreset = (gear) => {
  const preset = findGrinderPreset(gear.grinder);
  return preset?.unit === gear.unit ? preset : undefined;
};
const beanGear = (bean) => bean.gear ?? DEFAULT_GEAR;
const grindLabel = (gear, grind) => gear.unit === "클릭" ? `${grind}클릭` : `눈금 ${grind.toFixed(1)}`;

function cleanName(value) {
  return typeof value === "string" ? value.replace(/[\p{Cc}\p{Cf}]/gu, "") : value;
}

function gearName(raw, label, fallback = "") {
  const singleLine = typeof raw === "string" ? raw.replace(/[\s\u0085]+/gu, " ") : raw;
  if (fallback) beanText(singleLine, label, GEAR_NAME_LIMIT, true);
  return beanText(cleanName(singleLine), label, GEAR_NAME_LIMIT, !fallback) || fallback;
}

function findGrinderPreset(name) {
  const normalize = (value) => value.normalize().toLowerCase().replace(/\s/gu, "");
  const key = normalize(name);
  return GRINDERS.find(({ grinder, aliases }) => [grinder, ...aliases].some((alias) => normalize(alias) === key));
}

function myGearFor(grinder, dripper) {
  const preset = findGrinderPreset(grinder);
  if (!preset) return { grinder, dripper };
  return { grinder: preset.grinder, unit: preset.unit, rotation: preset.rotation, step: preset.step, dripper };
}

function validateGear(raw, storedId) {
  if (!isObject(raw)) throw new Error("장비 정보(gear)가 필요합니다.");
  const gear = {
    grinder: gearName(raw.grinder, "그라인더 이름", storedId && `이름 없는 그라인더 (${storedId})`),
    unit: raw.unit,
    dripper: gearName(raw.dripper, "드리퍼 이름", storedId && `이름 없는 드리퍼 (${storedId})`),
  };
  // 문자 정리로 다른 기준의 기존 값을 C5 Pro용으로 다시 해석하지 않는다.
  if (storedId && isC5(gear) && !isC5({ grinder: raw.grinder.replace(/[\s\u0085]+/gu, " ").trim() })) {
    gear.grinder += " (기존 입력)";
  }
  if (gear.unit !== "클릭" && gear.unit !== "눈금") throw new Error("조절 단위는 “클릭” 또는 “눈금”이어야 합니다.");
  if (isC5(gear) && gear.unit !== "클릭") throw new Error("타임모어 C5 Pro의 조절 단위는 클릭입니다.");
  return gear;
}

function parseGear(raw) {
  try {
    const { grinder, dripper } = JSON.parse(raw);
    return myGearFor(gearName(grinder, "그라인더 이름"), gearName(dripper, "드리퍼 이름"));
  } catch {
    return null;                     // 없거나 읽을 수 없으면 고르지 않은 것으로 본다
  }
}

function loadGear() {
  try { return parseGear(store.read(GEAR_KEY)); } catch { return null; }
}

function renderGear(bean, setting) {
  const gear = beanGear(bean);
  const c5 = isC5(gear);
  const grinderMismatch = !matchesMyGrinder(gear);
  const dripperMismatch = !sameDripper(gear, myGear);
  set("myGearSummary", gearLabel(myGear));
  set("grindHeading", `${gear.grinder} ${c5 ? "다이얼" : "분쇄도"}`);
  value("sDial", c5 ? setting.dial : grindLabel(gear, setting.grind));
  value("sClicks", c5 ? `${setting.grind ?? setting.clicks}클릭` : "");
  $("sClicks").hidden = !c5;
  $("gearMismatch").hidden = !grinderMismatch && !dripperMismatch;
  $("requestGearBean").hidden = !grinderMismatch;
  const warning = grinderMismatch ? `${gear.grinder} 기준 값입니다.` : "";
  const dripperWarning = dripperMismatch ? "드리퍼가 달라 종료 시간이 달라질 수 있습니다." : "";
  set("gearMismatchText", [warning, dripperWarning].filter(Boolean).join(" "));
  updatePreviewGear();
}

function showGearFields() {
  const customGrinder = $("grinderChoice").value === "custom";
  const customDripper = $("dripperChoice").value === "custom";
  $("customGrinder").hidden = !customGrinder;
  $("customDripper").hidden = !customDripper;
  $("grinderName").disabled = !customGrinder;
  $("dripperName").disabled = !customDripper;
  $("grinderName").required = customGrinder;
  $("dripperName").required = customDripper;
}

function openGear() {
  gearFormRaw = undefined;
  try {
    gearFormRaw = store.read(GEAR_KEY);
    const stored = parseGear(gearFormRaw);
    if (!stored && gearStored) return resumeSetup();      // 다른 탭에서 다시 설정했다
    myGear = stored ?? myGear;
  } catch { /* 읽지 못하면 지금 고른 장비를 그대로 보여 준다 */ }
  renderGear(plan.bean, plan.setting);
  const preset = grinderPreset(myGear);
  $("grinderChoice").value = preset?.grinder ?? "custom";
  $("grinderName").value = preset ? "" : myGear.grinder;
  $("dripperChoice").value = DRIPPERS.includes(myGear.dripper) ? myGear.dripper : "custom";
  $("dripperName").value = $("dripperChoice").value === "custom" ? myGear.dripper : "";
  showGearFields();
  set("gearError", "");
  $("gearDialog").showModal();
}

function saveGear() {
  if (!$("gearDialog").open) return;
  const grinderChoice = $("grinderChoice").value;
  const dripperName = $("dripperChoice").value === "custom" ? $("dripperName").value : $("dripperChoice").value;
  let gear;
  try {
    const dripper = gearName(dripperName, "드리퍼 이름");
    const grinder = grinderChoice === "custom" ? gearName($("grinderName").value, "그라인더 이름") : grinderChoice;
    gear = myGearFor(grinder, dripper);
  } catch (error) {
    set("gearError", error.message);
    return;
  }
  try {
    if (store.read(GEAR_KEY) !== gearFormRaw) {
      set("gearError", "다른 탭에서 내 장비가 바뀌었습니다. 창을 다시 열어 확인해 주세요.");
      return;
    }
    if (!gearStored) store.write(PICK_KEY, currentPick());
    store.write(GEAR_KEY, gear);
  } catch {
    set("gearError", "내 장비를 저장하지 못했습니다. 브라우저의 저장 공간이나 차단 설정을 확인해 주세요.");
    return;
  }
  myGear = gear;
  gearStored = true;
  set("storeNotice", "");
  renderGear(plan.bean, plan.setting);
  $("gearDialog").close();
}

function resetSetup() {
  if (state !== "ready" || document.body.dataset.view !== "setup") return;
  try {
    store.remove([GEAR_KEY, PICK_KEY, LEGACY_PICK_KEY]);
  } catch {
    set("gearError", RESET_FAILED);
    return;
  }
  set("beanNotice", "");
  resumeSetup();
}

function askReset() {
  if (state !== "ready") return;
  set("gearError", "");
  if (!window.confirm("내 장비와 마지막 선택(원두, 온도, 분량)을 지우고 처음부터 다시 설정할까요?\n추가한 내 원두는 지우지 않습니다. 음성과 비프 설정도 그대로 둡니다.")) return;
  return changeStorage(GEAR_KEY, resetSetup, () => set("gearError", RESET_FAILED));
}

// 다른 탭에서 장비나 처음 설정이 바뀌었다.
function syncGear() {
  if (document.body.dataset.view !== "setup") { gearChanged = true; return; }
  const stored = loadGear();
  if (step || (!stored && gearStored)) return resumeSetup();
  if (stored) {
    myGear = stored;
    gearStored = true;
  }
  renderGear(plan.bean, plan.setting);
}

function initGear() {
  for (const [id, names] of [["grinderChoice", GRINDERS.map((g) => g.grinder)], ["dripperChoice", DRIPPERS]]) {
    for (const name of [...names, "custom"]) {
      const option = appendBeanText($(id), "option", name === "custom" ? "직접 입력" : name);
      option.value = name;
    }
    $(id).addEventListener("change", showGearFields);
  }
  $("editGear").addEventListener("click", openGear);
  $("closeGear").addEventListener("click", () => $("gearDialog").close());
  $("resetSetup").addEventListener("click", askReset);
  $("gearForm").addEventListener("submit", (event) => {
    event.preventDefault();
    return changeStorage(GEAR_KEY, saveGear, (error) => set("gearError", error.message));
  });
  $("requestGearBean").addEventListener("click", () => openBean(beanLabel(plan.bean)));
  window.addEventListener("storage", (event) => {
    if (event.key === `coffee-${GEAR_KEY}` || event.key === null || (step && event.key === `coffee-${PICK_KEY}`)) syncGear();
  });
  window.addEventListener("pageshow", (event) => { if (event.persisted) syncGear(); });   // 뒤로 가기로 되살아난 화면은 알림을 놓쳤을 수 있다
}

// ── 처음 설정 ─────────────────────────────────────────────

const STEPS = ["gear", "bean", "amount"];
const STEP_TITLES = { gear: "쓰는 장비를 고르세요", bean: "원두를 고르세요", amount: "온도와 분량을 고르세요" };
let step = "gear";                   // 다 고르면 ""
let amountInputs = [], gearInputs = [];

const customName = (kind) => (picked(kind) === "custom" ? $(`${kind}FirstName`).value.trim() : picked(kind));

function savePick(pick) {
  try {
    store.write(PICK_KEY, pick);
  } catch {
    warnUnsaved();
  }
}
const warnUnsaved = () => set("storeNotice", "이 브라우저에 설정을 저장하지 못했습니다. 지금은 쓸 수 있지만 다음에 열면 다시 골라야 합니다.");

// 저장된 데서 이어 간다. 장비가 없으면 남아 있는 마지막 선택은 쓰지 않는다.
function resumeSetup(focus = true) {
  myGear = loadGear();
  gearStored = Boolean(myGear);
  const saved = (myGear && (store.get(PICK_KEY) ?? store.get(LEGACY_PICK_KEY))) || {};
  const keep = (items, id) => (items.some((item) => item.id === id) ? id : undefined);
  const pick = { bean: keep(data.beans, saved.bean), temp: keep(data.temps, saved.temp), size: keep(data.sizes, saved.size) };
  beanChoices(pick.bean);
  for (const input of amountInputs) input.checked = input.value === pick[input.name];
  const next = !myGear ? "gear" : !pick.bean ? "bean" : !pick.temp || !pick.size ? "amount" : "";
  if (next !== "gear" || step !== "gear" || !focus) fillGearStep();     // 고르던 장비는 다른 탭 때문에 지우지 않는다
  showStep(next, focus);
}

function fillGearStep() {
  const chosen = {
    grinder: myGear && (grinderPreset(myGear)?.grinder ?? "custom"),
    dripper: myGear && (DRIPPERS.includes(myGear.dripper) ? myGear.dripper : "custom"),
  };
  for (const input of gearInputs) input.checked = input.value === chosen[input.name];
  for (const kind of ["grinder", "dripper"]) $(`${kind}FirstName`).value = chosen[kind] === "custom" ? myGear[kind] : "";
}

function showStep(next, focus = true) {
  step = next;
  if ($("gearDialog").open) $("gearDialog").close();
  if (step !== "bean" && $("beanDialog").open) $("beanDialog").close();
  const visible = {
    stepHead: step, stepNav: step, gearStep: step === "gear", pickers: step !== "gear",
    editGear: !step, beanStep: step === "bean", beans: step !== "amount", beanActions: step !== "amount", addBean: !step,
    temps: step !== "bean", sizes: step !== "bean", brewCard: !step, timeline: !step, start: !step,
    stepBack: step !== "gear",
  };
  for (const [id, show] of Object.entries(visible)) $(id).hidden = !show;
  set("stepError", "");
  if (step) {
    plan = null;                     // 다시 고르는 동안 이전 값으로 추출하지 못하게 한다
    STEPS.forEach((name, i) => {
      const item = $(`${name}Mark`);
      item.dataset.done = i < STEPS.indexOf(step);
      if (name === step) item.setAttribute("aria-current", "step"); else item.removeAttribute("aria-current");
    });
    set("stepTitle", `${STEPS.indexOf(step) + 1}단계. ${STEP_TITLES[step]}`);
  }
  choose();
  if (!focus) return;
  window.scrollTo(0, 0);
  $(step ? "stepTitle" : "setup").focus({ preventScroll: true });
}

function renderStep() {
  const pick = currentPick();
  const missing = {
    gear: !picked("grinder") ? "그라인더를 고르세요" : !customName("grinder") ? "그라인더 이름을 적으세요"
      : !picked("dripper") ? "드리퍼를 고르세요" : !customName("dripper") ? "드리퍼 이름을 적으세요" : "",
    bean: pick.bean ? "" : "원두를 고르세요",
    amount: !pick.temp ? "온도를 고르세요" : !pick.size ? "분량을 고르세요" : "",
  }[step];
  $("stepNext").disabled = Boolean(missing);
  set("stepNext", missing || { gear: "다음: 원두", bean: "다음: 온도와 분량", amount: "설정 완료" }[step]);
  for (const kind of ["grinder", "dripper"]) $(`${kind}First`).hidden = picked(kind) !== "custom";
  const bean = data.beans.find(({ id }) => id === pick.bean);
  set("stepHint", step === "gear" ? "분쇄 값은 그라인더마다 다릅니다."
    : [gearLabel(myGear), step === "amount" ? beanLabel(bean) : ""].filter(Boolean).join(" · "));
  if (step === "gear") return;
  $("exampleWarning").hidden = isC5(myGear);
  set("exampleWarningText", `예시 원두의 분쇄 값은 ${DEFAULT_GEAR.grinder} 기준이라 ${myGear.grinder}에 맞지 않습니다. 원두 이름을 넣어 내 장비에 맞는 값을 먼저 받으세요.`);
}

function nextStep() {
  if ($("stepNext").disabled) return;
  if (step === "bean") return showStep("amount");
  if (step === "amount") {
    savePick(currentPick());
    return showStep("");
  }
  let gear;
  try {
    gear = myGearFor(gearName(customName("grinder"), "그라인더 이름"), gearName(customName("dripper"), "드리퍼 이름"));
  } catch (error) {
    set("stepError", error.message);
    return;
  }
  const go = (stored) => {
    myGear = gear;
    gearStored = stored;
    if (stored) set("storeNotice", ""); else warnUnsaved();
    updatePreviewGear();
    showStep("bean");
  };
  return changeStorage(GEAR_KEY, () => {
    // 이전 방문의 선택이 새로고침 뒤에 되살아나지 않게, 이번에 고른 것만 장비보다 먼저 적는다.
    store.write(PICK_KEY, currentPick());
    store.write(GEAR_KEY, gear);
    go(true);
  }, () => go(false));
}

function initSetup() {
  const change = () => { set("stepError", ""); renderStep(); };
  const custom = { id: "custom", name: "직접 입력" };
  gearInputs = [
    ...choices($("grinderFirstChoices"), "grinder", [...GRINDERS.map(({ grinder }) => ({ id: grinder, name: grinder })), custom], undefined, change),
    ...choices($("dripperFirstChoices"), "dripper", [...DRIPPERS.map((name) => ({ id: name, name: name.replace(V60, "") })), custom], undefined, change),
  ];
  amountInputs = [
    ...choices($("temps"), "temp", data.temps, undefined, pickOptions),
    ...choices($("sizes"), "size", data.sizes.map((s) => ({ id: s.id, name: `${sizeName(s)} ${s.coffee}g` })), undefined, pickOptions),
  ];
  for (const id of ["grinderFirstName", "dripperFirstName"]) $(id).addEventListener("input", change);
  $("stepNext").addEventListener("click", nextStep);
  $("stepBack").addEventListener("click", () => showStep(STEPS[STEPS.indexOf(step) - 1]));
  $("beanStepAdd").addEventListener("click", () => openBean());
  $("beanStepRequest").addEventListener("click", () => {
    const bean = data.beans.find(({ id }) => id === picked("bean"));
    openBean(bean && beanLabel(bean));
  });
}

// ── AI 원두 가져오기 ────────────────────────────────────────

const BEAN_VERSION = 2;
const BEAN_LIMIT = 30;
const JSON_LIMIT = 750000;
const JSON_CANDIDATE_LIMIT = 32;
const LEGACY_BEAN_KEY = "beans";
const BEAN_KEY = "beans-v2";
const PICK_KEY = "pick-v2";
const LEGACY_PICK_KEY = "pick";
let builtInBeans, customBeans = [];
let draftBeans = [];
let beansChanged = false;

const basisName = (basis) => basis === "추정" ? "AI 추정" : basis;
const dialFor = (clicks) => `${Math.floor(clicks / 3)}.${clicks % 3}`;
const isObject = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
const beanLabel = (bean) => [bean.roaster, bean.name].filter(Boolean).join(" ");
const beanKey = ({ bean, gear }) => JSON.stringify([bean.roaster.normalize(), bean.name.normalize(), grinderIdentity(gear.grinder)]);
const profileKeys = () => data.sizes.flatMap((size) => data.temps.map((temp) => `${size.id}_${temp.id}`));

function profileName(key) {
  const [size, temp] = key.split("_");
  return `${data.sizes.find((s) => s.id === size).name} ${data.temps.find((t) => t.id === temp).name}`;
}

function beanText(value, label, limit, required = false) {
  if (value === undefined && !required) return "";
  if (typeof value !== "string") throw new Error(`${label}은(는) 문자열로 적어 주세요.`);
  if (value.length > limit) throw new Error(`${label}은(는) ${limit}자 이하여야 합니다.`);
  const text = value.trim();
  if (required && !text) throw new Error(`${label}을(를) 입력해 주세요.`);
  return text;
}

function beanInteger(value, label) {
  const number = typeof value === "string" && /^-?\d+$/.test(value.trim()) ? Number(value) : value;
  if (!Number.isSafeInteger(number)) throw new Error(`${label}은(는) 정수로 적어 주세요.`);
  return number;
}

function safeSource(value) {
  if (!value) return "";
  try {
    if (/^https?:\/\//i.test(value)) return new URL(value).href;
  } catch {
    // 잘못된 주소는 아래에서 알린다.
  }
  throw new Error("출처 주소는 http 또는 https로 시작하는 올바른 주소여야 합니다.");
}

function finishRange(profile) {
  const lastPour = Math.max(...profile.steps.filter((step) => step.kind === "pour").map((step) => step.end));
  return [lastPour + 15, lastPour + 150];
}

function validateGrind(raw, gear, label) {
  if (gear.unit === "클릭") {
    const clicks = beanInteger(raw, `${label}의 클릭 수`);
    const [min, max] = isC5(gear) ? [10, 60] : [1, MAX_GRIND];
    if (clicks < min || clicks > max) throw new Error(`${label}의 클릭 수는 ${min}~${max}이어야 합니다.`);
    return clicks;
  }
  const number = typeof raw === "string" && /^\d+(\.\d)?$/.test(raw.trim()) ? Number(raw) : raw;
  if (!Number.isFinite(number) || !Number.isInteger(number * 10) || number <= 0 || number > MAX_GRIND) {
    throw new Error(`${label}의 눈금은 0 초과 ${MAX_GRIND} 이하이고 소수 한 자리까지 적을 수 있습니다.`);
  }
  return number;
}

function validateBean(entry, version, storedId) {
  if (!isObject(entry) || !isObject(entry.bean)) throw new Error("원두 정보(bean)가 필요합니다.");
  const raw = entry.bean;
  if (storedId) beanText(raw.name, "원두 이름", 120, true);
  const name = beanText(cleanName(raw.name), "원두 이름", 120, !storedId)
    || `이름 없는 원두 (${storedId})`;
  const notes = raw.notes === undefined ? [] : raw.notes;
  if (!Array.isArray(notes) || notes.length > 8) throw new Error("테이스팅 노트는 8개 이하의 문자열 배열로 적어 주세요.");
  const bean = {
    name,
    roaster: beanText(cleanName(raw.roaster), "로스터", 120),
    roast: beanText(raw.roast, "로스팅", 80),
    notes: notes.map((note, i) => beanText(note, `테이스팅 노트 ${i + 1}`, 64, true)),
    tip: beanText(raw.tip, "추출 팁", 500),
    sourceUrl: beanText(raw.sourceUrl, "출처 주소", 2048),
  };
  safeSource(bean.sourceUrl);
  const { grinder, unit, dripper } = version === 1 ? DEFAULT_GEAR : validateGear(entry.gear, storedId);
  const gear = { grinder, unit, dripper };
  if (!isObject(entry.settings)) throw new Error("추출 설정(settings)이 필요합니다.");
  const settings = {};
  for (const key of profileKeys()) {
    const label = profileName(key), item = entry.settings[key];
    if (!isObject(item)) throw new Error(`${label}의 추출 설정이 필요합니다.`);
    const temp = beanInteger(item.temp, `${label}의 물 온도`);
    if (temp < 80 || temp > 100) throw new Error(`${label}의 물 온도는 80~100℃여야 합니다.`);
    const grind = validateGrind(version === 1 ? item.clicks : item.grind, gear, label);
    const finish = beanInteger(item.finish, `${label}의 종료 시간`);
    const [min, max] = finishRange(data.profiles[key]);
    if (finish < min) throw new Error(`${label}의 종료 시간이 너무 짧습니다. 최소 ${min}초입니다.`);
    if (finish > max) throw new Error(`${label}의 종료 시간이 너무 깁니다. 최대 ${max}초입니다.`);
    if (item.basis !== "공식" && item.basis !== "추정") throw new Error(`${label}의 근거는 “공식” 또는 “추정”이어야 합니다.`);
    settings[key] = { temp, grind, finish, basis: item.basis };
  }
  return { bean, gear, settings };
}

function readBeanJson(text) {
  if (text.length > JSON_LIMIT) throw new Error(`붙여넣은 JSON이 너무 깁니다. 최대 ${JSON_LIMIT.toLocaleString()}자입니다.`);
  if (!text.trim()) throw new Error("원두 JSON 또는 백업 JSON을 붙여넣어 주세요.");
  try { return JSON.parse(text); } catch {
    // 원문이 JSON이 아니면 코드펜스와 설명문 안에서 찾는다.
  }
  let fallback;
  for (const fix of [false, true]) {
    const source = fix ? normalizeBeanJson(text) : text;
    const groups = [fencedJson(text, fix), embeddedObjects(source)];
    if (fix && source !== text) groups.unshift([source]);
    for (const candidates of groups) {
      let attempts = 0;
      for (const candidate of candidates) {
        try {
          const payload = JSON.parse(candidate);
          if (isObject(payload) && Object.hasOwn(payload, "schemaVersion")) return payload;
          if (fallback === undefined) fallback = payload;
        } catch {
          // 설명에 나온 중괄호 묶음은 건너뛴다.
        }
        if (++attempts === JSON_CANDIDATE_LIMIT) break;
      }
    }
  }
  if (fallback !== undefined) return fallback;
  throw new Error("JSON을 읽을 수 없습니다. 괄호, 쉼표, 따옴표를 확인해 주세요.");
}

function* fencedJson(text, fix) {
  for (const match of text.matchAll(/`{3}(?:json)?([\s\S]*?)`{3}/gi)) {
    yield fix ? normalizeBeanJson(match[1]) : match[1];
  }
}

function* embeddedObjects(text) {
  let start = 0, depth = 0, quoted = false, escaped = false;
  for (let i = 0; i < text.length; i++) {
    const char = text[i];
    if (quoted) {
      if (escaped) escaped = false;
      else if (char === "\\") escaped = true;
      else if (char === '"') quoted = false;
    } else if (char === "{") {
      if (depth++ === 0) start = i;
    } else if (depth && char === '"') quoted = true;
    else if (depth && char === "}" && --depth === 0) yield text.slice(start, i + 1);
  }
}

function normalizeBeanJson(text) {
  let closing = "", escaped = false;
  return Array.from(text, (char) => {
    if (escaped) { escaped = false; return char; }
    if (closing) {
      if (char === "\\") escaped = true;
      if (char === closing) { closing = ""; return '"'; }
      return char;
    }
    if (char === '"' || char === "“" || char === "”") {
      closing = char === '"' ? '"' : "”";
      return '"';
    }
    return char === "\u00a0" ? " " : char;
  }).join("");
}

function importBeans(text) {
  const payload = readBeanJson(text);
  if (!isObject(payload)) throw new Error("JSON은 중괄호로 시작하는 객체여야 합니다.");
  if (![1, BEAN_VERSION].includes(payload.schemaVersion)) throw new Error("지원하는 JSON 버전은 schemaVersion 1과 2입니다.");
  const entries = Object.hasOwn(payload, "beans") ? payload.beans : [payload];
  if (!Array.isArray(entries) || entries.length > BEAN_LIMIT) throw new Error(`백업의 원두 목록(beans)은 ${BEAN_LIMIT}개 이하의 배열이어야 합니다.`);
  if (!entries.length) throw new Error("백업에 불러올 원두가 없습니다.");
  const known = new Set();
  return alignGrinders(entries.map((entry, index) => {
    try {
      const validated = validateBean(entry, payload.schemaVersion), key = beanKey(validated);
      if (known.has(key)) throw new Error("같은 로스터·원두 이름·그라인더 조합이 목록에 두 번 있습니다.");
      known.add(key);
      return validated;
    } catch (error) {
      throw new Error(entries.length > 1 ? `${index + 1}번째 원두 · ${error.message}` : error.message);
    }
  }), known);
}

// 새로 받은 원두의 그라인더 이름을 목록 이름으로 맞춘다. 이미 저장된 원두는 고치지 않고 비교할 때만 맞춰 본다.
// 맞추면 겹치거나 C5 Pro 범위를 벗어나는 값은 적힌 이름 그대로 두어, 읽히던 JSON과 백업이 거절되지 않게 한다.
function alignGrinders(entries, known) {
  return entries.map((entry) => {
    const aligned = { ...entry, gear: { ...entry.gear, grinder: listedGrinder(entry.gear) } };
    const key = beanKey(aligned);
    if (key === beanKey(entry)) return aligned;
    if (known.has(key)) return entry;
    try {
      validateGear(aligned.gear);
      for (const { grind } of Object.values(aligned.settings)) validateGrind(grind, aligned.gear, "");
    } catch {
      return entry;
    }
    known.add(key);
    return aligned;
  });
}

function materializeBean({ id, bean, gear, settings }) {
  return {
    ...bean, id, gear, notes: bean.notes.join(", "),
    settings: Object.fromEntries(Object.entries(settings).map(([key, item]) => [key, {
      ...item, dial: isC5(gear) ? dialFor(item.grind) : undefined, window: [item.finish - 15, item.finish + 15],
    }])),
  };
}

function readBeanStorage() {
  const raw = store.read(BEAN_KEY);
  return raw === null ? { raw: store.read(LEGACY_BEAN_KEY), legacy: true } : { raw, legacy: false };
}

function loadBeans() {
  let raw = null;
  let legacy;
  try {
    ({ raw, legacy } = readBeanStorage());
    if (raw === null) return { valid: [], damaged: [], deferred: [], duplicates: 0, overflow: 0, raw, legacy };
    const saved = JSON.parse(raw);
    if (!isObject(saved) || ![1, BEAN_VERSION].includes(saved.schemaVersion) || !Array.isArray(saved.beans)) throw new Error();
    const ids = new Set(builtInBeans.map((bean) => bean.id)), keys = new Set();
    const valid = [], damaged = [], deferred = [];
    let duplicates = 0, overflow = 0;
    const check = (record, version) => {
      let entry;
      try {
        if (!isObject(record) || typeof record.id !== "string"
            || !/^my-\d{1,16}-\d{1,6}$/.test(record.id)) throw new Error();
        entry = { ...validateBean(record, version, record.id), id: record.id };
      } catch {
        damaged.push(record);
        return;
      }
      const key = beanKey(entry);
      if (ids.has(entry.id) || keys.has(key)) {
        duplicates++;
        deferred.push(entry);
      } else if (valid.length >= BEAN_LIMIT) {
        overflow++;
        deferred.push(entry);
      } else {
        ids.add(entry.id);
        keys.add(key);
        valid.push(entry);
      }
    };
    for (const record of saved.beans) check(record, saved.schemaVersion);
    for (const record of storedList(saved.deferred)) check(record, saved.schemaVersion);
    for (const record of storedList(saved.damaged)) {
      // v1에서 보존한 원문도 다음 앱 버전에서 다시 확인할 수 있게 한다.
      const version = saved.schemaVersion === BEAN_VERSION && isObject(record) && Object.hasOwn(record, "gear") ? BEAN_VERSION : 1;
      check(record, version);
    }
    return { valid, damaged, deferred, duplicates, overflow, raw, legacy };
  } catch {
    return { valid: [], damaged: [], deferred: [], raw, legacy, blocked: true };
  }
}

const storedList = (value) => value === undefined ? [] : [value].flat();
const deferredNotice = ({ duplicates, overflow }) => [
  duplicates ? `중복된 원두 ${duplicates}개가 보류됐습니다.` : "",
  overflow ? `저장 한도 ${BEAN_LIMIT}개를 넘은 원두 ${overflow}개가 보류됐습니다.` : "",
].filter(Boolean).join(" ");

function showStoredBeans(saved) {
  customBeans = saved.valid;
  data.beans = [...builtInBeans, ...customBeans.map(materializeBean)];
  const damage = saved.blocked ? "내 원두 저장소를 읽을 수 없습니다. 원문은 그대로 보관됩니다."
    : saved.damaged.length ? "일부 내 원두를 읽을 수 없습니다. 해당 저장 원문은 그대로 보관됩니다." : "";
  set("beanWarning", [damage, deferredNotice(saved)].filter(Boolean).join(" "));
  const canClean = saved.raw !== null && (saved.blocked || saved.damaged.length > 0);
  $("copyDamagedBeans").hidden = !canClean;
  $("cleanDamagedBeans").hidden = !canClean;
  $("copyDeferredBeans").hidden = !saved.deferred.length;
}

function beanChoices(selected) {
  $("beanChoices").replaceChildren();
  choices($("beanChoices"), "bean", data.beans.map((bean) => ({
    ...bean,
    tag: builtInBeans.includes(bean) ? `예시 · ${DEFAULT_GEAR.grinder} 기준` : "",
    sub: builtInBeans.includes(bean) ? bean.notes : [bean.roaster, bean.gear.grinder, bean.notes].filter(Boolean).join(" · "),
  })), selected, pickOptions);
}

function refreshBeans(saved, preferred, persist = false) {
  showStoredBeans(saved);
  beanChoices(step || data.beans.some(({ id }) => id === preferred) ? preferred : builtInBeans[0].id);
  choose(persist);
}

function writeBeans(saved, beans, preferred, cleanDamage = false) {
  let latest;
  try {
    latest = readBeanStorage();
  } catch {
    throw new Error("내 원두 저장소를 읽을 수 없어 변경할 수 없습니다.");
  }
  if (latest.raw !== saved.raw || latest.legacy !== saved.legacy) {
    throw new Error("다른 탭에서 내 원두가 바뀌었습니다. 다시 시도해 주세요.");
  }
  try {
    const payload = { schemaVersion: BEAN_VERSION, beans };
    if (!cleanDamage && saved.damaged.length) payload.damaged = saved.damaged;
    if (saved.deferred.length) payload.deferred = saved.deferred;
    store.write(BEAN_KEY, payload);
  } catch {
    throw new Error("내 원두를 저장하지 못했습니다. 브라우저의 저장 공간이나 차단 설정을 확인해 주세요.");
  }
  refreshBeans(loadBeans(), preferred, !cleanDamage);
}

function cleanDamagedBeans() {
  const saved = loadBeans();
  if (saved.raw === null || (!saved.blocked && !saved.damaged.length)) return;
  const scope = saved.blocked ? "읽을 수 없는 내 원두 저장값 전체를 지울까요?"
    : `손상된 원두 ${saved.damaged.length}개를 지울까요? 정상 원두는 남습니다.`;
  if (!window.confirm(`먼저 ‘손상된 저장 원문 복사’로 원문을 백업하는 것을 권합니다.\n${scope}`)) return;
  try {
    writeBeans(saved, saved.valid, picked("bean"), true);
    set("copyNotice", "손상된 저장값을 정리했습니다.");
  } catch (error) {
    set("copyNotice", error.message);
  }
}

function saveDraft() {
  if (!draftBeans.length) return;
  set("saveBeanError", "");
  try {
    const saved = loadBeans(), records = saved.valid.slice();
    if (saved.blocked) throw new Error("내 원두 저장소를 읽을 수 없어 저장할 수 없습니다.");
    // 별칭으로 저장된 같은 원두도 찾되, 이름이 그대로 같은 것을 먼저 쓴다.
    const existing = new Map(records.map((entry, index) => [beanKey({ ...entry, gear: { grinder: listedGrinder(entry.gear) } }), index]));
    records.forEach((entry, index) => existing.set(beanKey(entry), index));
    const matches = draftBeans.map((entry) => existing.get(beanKey(entry)));
    const replacements = matches.filter((index) => index !== undefined).map((index) => records[index]);
    if (saved.valid.length + draftBeans.length - replacements.length > BEAN_LIMIT) {
      throw new Error(`내 원두는 최대 ${BEAN_LIMIT}개까지 저장할 수 있습니다.`);
    }
    if (replacements.length) {
      const names = replacements.map(({ bean, gear }) => `${beanLabel(bean)} · ${gear.grinder}`).join(", ");
      if (!window.confirm(`이미 있는 내 원두를 새 설정으로 바꿀까요?\n${names}`)) return;
    }
    const ids = new Set([...builtInBeans, ...records, ...saved.deferred].map((entry) => entry.id));
    const stamp = Date.now();
    let sequence = 0;
    let selected;
    draftBeans.forEach((entry, i) => {
      const index = matches[i];
      let id = records[index]?.id;
      if (!id) {
        do { id = `my-${stamp}-${sequence++}`; } while (ids.has(id));
        ids.add(id);
      }
      records[index ?? records.length] = { ...entry, id };
      selected ??= id;
    });
    writeBeans(saved, records, selected);
    set("beanNotice", `${draftBeans.length}개 원두를 저장했습니다.`);
    $("beanJson").value = "";
    clearPreview();
    $("beanDialog").close();
  } catch (error) {
    set("saveBeanError", error.message);
  }
}

function deleteSelectedBean() {
  const selected = customBeans.find(({ id }) => id === picked("bean"));
  if (!selected || !window.confirm(`‘${beanLabel(selected.bean)} · ${selected.gear.grinder}’ 원두를 삭제할까요?`)) return;
  try {
    const saved = loadBeans();
    if (saved.blocked) throw new Error("내 원두 저장소를 읽을 수 없어 삭제할 수 없습니다.");
    const current = saved.valid.find(({ id }) => id === selected.id);
    if (!current || JSON.stringify(current.bean) !== JSON.stringify(selected.bean)
        || !sameGear(current.gear, selected.gear)
        || JSON.stringify(current.settings) !== JSON.stringify(selected.settings)) {
      refreshBeans(saved, selected.id);
      throw new Error("다른 탭에서 이 원두가 바뀌었습니다. 다시 확인해 주세요.");
    }
    const records = saved.valid.filter(({ id }) => id !== current.id);
    writeBeans(saved, records, step ? undefined : builtInBeans[0].id);
    const restored = customBeans.some((entry) => beanKey(entry) === beanKey(current));
    set("beanNotice", `‘${selected.bean.name}’ 원두를 삭제했습니다.${restored ? " 보류된 같은 원두가 복원됐습니다." : ""}`);
  } catch (error) {
    set("beanNotice", error.message);
  }
}

function beanPrompt(subject) {
  const keys = profileKeys();
  const amounts = keys.map((key) => {
    const { coffee, water, ice } = data.profiles[key];
    return `${key} ${coffee}g/물 ${water}g${ice ? `+얼음 ${ice}g` : ""}`;
  });
  const reference = builtInBeans.map((bean) =>
    `${bean.roast}: ${keys.map((key) => `${bean.settings[key].clicks}/${bean.settings[key].finish}`).join(", ")}`
    + ` (${bean.settings.regular_hot.temp}℃)`);
  const { grinder, unit, dripper, rotation, step } = myGear;
  const c5 = isC5(myGear);
  const grinderName = c5 ? DEFAULT_GEAR.grinder : JSON.stringify(grinder);
  const dripperName = DRIPPERS.includes(dripper) ? dripper : JSON.stringify(dripper);
  const standardC40 = grinder === "코만단테 C40";
  const { pourOver } = grinderPreset(myGear) ?? {};
  const stepSpec = standardC40 ? `클릭당 버 수직 이동 약 ${step}mm(계산값)` : `클릭당 ${step}mm`;
  const specs = [
    standardC40 ? "기본 클릭 기준, Red Clix 제외" : "",
    rotation ? `1바퀴 ${rotation}클릭` : "",
    step ? stepSpec : "",
    pourOver ? `공식 핸드드립 권장 ${pourOver.join("~")}클릭` : "",
  ].filter(Boolean).join(", ");
  const benchmark = c5 ? "[내 기준값: 클릭/종료 초, 위 순서대로]"
    : "[내 기준값: 타임모어 C5 Pro(클릭당 0.031mm) 기준, 클릭/종료 초, 위 순서대로]";
  const clickRule = `grind는 영점부터 센 총 클릭 수(정수 1~${MAX_GRIND})야.`;
  const grindRule = c5 && unit ? "grind는 클릭 수 정수 10~60이야."
    : unit ? clickRule
    : `grind는 gear.unit에 맞춰 적어. “클릭”이면 영점부터 센 총 클릭 수(정수 1~${MAX_GRIND}), “눈금”이면 0 초과 ${MAX_GRIND} 이하의 다이얼 숫자(소수 한 자리까지)야. 다이얼 숫자를 클릭 수로 적지 마.`;
  const comparison = c5 ? "나머지는 로스팅과 가공 방식을 내 기준값과 비교해 정하고 “추정”으로 적어."
    : "기준 클릭 수를 그대로 쓰거나 클릭당 이동 거리만으로 단순 환산하지 마. 내 그라인더 제조사나 로스터의 V60 권장 범위를 찾아 로스팅과 가공 방식에 맞춰 굵기를 정해. 권장 범위를 찾을 수 없거나 내 장비·추출량에 맞는 공식 값이 없으면 basis를 “추정”으로 적어.";
  const example = {
    schemaVersion: BEAN_VERSION,
    bean: { name: "예시 원두", roaster: "", roast: "", notes: [], tip: "", sourceUrl: "" },
    gear: { grinder, unit: unit ?? (c5 ? "클릭" : "눈금"), dripper },
    settings: Object.fromEntries(keys.map((key) => {
      const { clicks, finish, temp } = builtInBeans[0].settings[key];
      const grind = c5 ? clicks : pourOver ? pourOver[0] : unit ? 30 : 6.5;
      return [key, { temp: Number(temp.split("~")[0]), grind, finish, basis: "추정" }];
    })),
  };
  const pairs = (items) => data.sizes.map((_, i) => items.slice(i * data.temps.length, (i + 1) * data.temps.length).join(", ")).join("\n");
  const gearRule = unit ? "gear의 grinder, unit, dripper는 아래 예시에서 그대로 가져오고 바꾸지 마."
    : "gear의 grinder와 dripper는 아래 예시에서 그대로 가져와. 제조사나 로스터 자료에서 이 그라인더의 조절 방식과 V60 권장 범위를 찾아 gear.unit을 직접 정해. 영점부터 센 총 클릭 수로 쓰는 제품은 “클릭”, 다이얼 숫자로 쓰는 제품은 “눈금”이야. 확인한 근거가 없으면 basis를 “추정”으로 적어.";
  const missingSpecs = [!rotation && "1바퀴 클릭 수", !step && "클릭당 이동 거리"].filter(Boolean).join(", ");
  const lookUpSpecs = unit && missingSpecs
    ? ` 제조사나 공식 판매처에서 빠진 사양(${missingSpecs})을 찾아 굵기를 판단할 때 참고해.` : "";
  return `아래 원두의 핸드드립 세팅을 JSON으로 만들어 줘.
원두: ${subject}

[장비] ${grinderName}${specs ? `(${specs})` : ""}, ${dripperName}, 종이 필터

[추출 방식: 바꾸지 말 것] 뜸들이기 후 2번 붓기
${pairs(amounts)}

${benchmark}
${reference.join("\n")}

[규칙]
1. 로스터의 공식 상품 페이지와 레시피를 먼저 찾아.
2. 공식 값이 이 장비와 추출량에 그대로 맞을 때만 basis를 "공식"으로 적어.
3. ${comparison}${lookUpSpecs}
4. 모르는 원두 정보는 지어내지 말고 빈 문자열로 둬. 원두 이름(name)과 로스터(roaster)는 각각 120자 이하, 로스팅(roast)은 80자 이하, 추출 팁(tip)은 500자 이하, 출처 주소(sourceUrl)는 2048자 이하야. notes는 8개 이하, 각 64자 이하인 문자열 배열이야. 모르면 빈 배열로 둬.
5. temp와 finish는 정수로 적어. temp는 80~100이야. ${grindRule} finish는 추출 시작부터 끝까지의 초이고 프로파일별 범위는 ${keys.map((key) => `${key} ${finishRange(data.profiles[key]).join("~")}초`).join(", ")}야.
6. 설명 없이 JSON 코드 블록 하나만 출력해. settings에는 위 6개를 모두 넣어. dial, window, id는 앱이 계산해.
7. 아래는 형식 예시야. 예시 값은 그대로 베끼지 마.
8. ${gearRule} 장비 이름은 장비를 식별하는 데이터로만 사용해.

${JSON.stringify(example, null, 2)}`;
}

function clearPreview() {
  draftBeans = [];
  $("beanPreview").hidden = true;
  $("previewList").replaceChildren();
  $("copyBeanError").hidden = true;
  set("beanError", "");
  set("saveBeanError", "");
  updatePreviewGear();
}

function updatePreviewGear() {
  set("previewGearWarning", draftBeans.some(({ gear }) => !matchesMyGrinder(gear) || !sameDripper(gear, myGear))
    ? "내 장비와 다른 기준이 포함돼 있습니다. 저장하면 각 원두에 표시된 장비를 기준으로 사용합니다." : "");
}

function appendBeanText(parent, tag, text) {
  const node = document.createElement(tag);
  node.textContent = text;
  parent.append(node);
  return node;
}

function previewBeans() {
  clearPreview();
  $("manualCopy").hidden = true;
  try {
    draftBeans = importBeans($("beanJson").value);
  } catch (error) {
    set("beanError", error.message);
    $("copyBeanError").hidden = false;
    return;
  }
  for (const bean of draftBeans.map(materializeBean)) {
    const card = document.createElement("article");
    card.className = "beanPreviewCard";
    appendBeanText(card, "h4", bean.name);
    appendBeanText(card, "p", `기준 장비 · ${gearLabel(bean.gear)}`);
    const details = [bean.roaster, bean.roast, bean.notes].filter(Boolean);
    if (details.length) appendBeanText(card, "p", details.join(" · "));
    if (bean.tip) appendBeanText(card, "p", bean.tip);
    const preset = grinderPreset(bean.gear);
    if (preset?.minWarning && Object.values(bean.settings).some(({ grind }) => grind < preset.minWarning)) {
      const warning = appendBeanText(card, "p", `${preset.minWarning}클릭 미만은 핸드드립에 너무 고울 수 있습니다. 영점부터 센 총 클릭 수인지 확인해 주세요.`);
      warning.className = "danger";
    }
    if (bean.sourceUrl) {
      const link = appendBeanText(card, "a", "출처 페이지 열기");
      Object.assign(link, { href: safeSource(bean.sourceUrl), target: "_blank", rel: "noopener noreferrer" });
    }
    const table = document.createElement("table");
    table.setAttribute("aria-label", `${bean.name} 추출 설정`);
    const head = table.createTHead().insertRow();
    const grindHeaders = isC5(bean.gear) ? ["클릭", "다이얼"] : [bean.gear.unit];
    for (const label of ["분량", "온도", ...grindHeaders, "종료", "근거"]) {
      appendBeanText(head, "th", label).scope = "col";
    }
    const body = table.createTBody();
    for (const [key, item] of Object.entries(bean.settings)) {
      const row = body.insertRow();
      appendBeanText(row, "th", profileName(key)).scope = "row";
      const grindValues = isC5(bean.gear) ? [item.grind, item.dial] : [grindLabel(bean.gear, item.grind)];
      for (const text of [`${item.temp}℃`, ...grindValues, mmss(item.finish), basisName(item.basis)]) {
        appendBeanText(row, "td", text);
      }
    }
    card.append(table);
    $("previewList").append(card);
  }
  updatePreviewGear();
  $("beanPreview").hidden = false;
  $("previewTitle").focus({ preventScroll: true });
  $("previewTitle").scrollIntoView({ block: "start" });
}

async function copyBeanText(text, notice, success, detail = "") {
  $("manualCopy").hidden = true;
  set(notice, "");
  try {
    await navigator.clipboard.writeText(text);
    set(notice, [success, detail].filter(Boolean).join(" "));
  } catch {
    if (!$("beanDialog").open) return;
    $("copyText").value = text;
    $("manualCopy").hidden = false;
    $("copyText").focus();
    $("copyText").select();
    set(notice, detail);
  }
}

function openBean(subject) {
  set("beanNotice", "");
  if (subject !== undefined) $("beanSubject").value = subject;
  $("beanDialog").showModal();
}

function initBeans() {
  builtInBeans = data.beans;
  showStoredBeans(loadBeans());
  $("addBean").disabled = false;
  $("addBean").addEventListener("click", () => openBean());
  $("closeBean").addEventListener("click", () => $("beanDialog").close());
  $("beanDialog").addEventListener("close", () => {
    $("manualCopy").hidden = true;
    $("copyText").value = "";
    set("promptNotice", "");
    set("copyNotice", "");
  });
  $("beanJson").addEventListener("input", clearPreview);
  $("validateBean").addEventListener("click", previewBeans);
  $("saveBeans").addEventListener("click", () => changeStorage(BEAN_KEY, saveDraft, (error) => set("saveBeanError", error.message)));
  $("deleteBean").addEventListener("click", () => changeStorage(BEAN_KEY, deleteSelectedBean, (error) => set("beanNotice", error.message)));
  $("cleanDamagedBeans").addEventListener("click", () => changeStorage(BEAN_KEY, cleanDamagedBeans, (error) => set("copyNotice", error.message)));
  $("copyPrompt").addEventListener("click", () => {
    const subject = $("beanSubject").value.trim();
    if (!subject) {
      $("manualCopy").hidden = true;
      set("promptNotice", "원두 이름이나 상품 주소를 입력해 주세요.");
      $("beanSubject").focus();
      return;
    }
    return copyBeanText(beanPrompt(subject), "promptNotice", "프롬프트를 복사했습니다.");
  });
  $("copyBeanError").addEventListener("click", () => copyBeanText($("beanError").textContent, "copyNotice", "검증 오류를 복사했습니다."));
  $("copyBackup").addEventListener("click", () => {
    const saved = loadBeans();
    if (saved.blocked) {
      set("copyNotice", "내 원두 저장소를 읽을 수 없어 백업을 복사할 수 없습니다.");
      return;
    }
    const beans = saved.valid.map(({ bean, gear, settings }) => ({ bean, gear, settings }));
    const text = JSON.stringify({ schemaVersion: BEAN_VERSION, beans }, null, 2);
    const detail = [
      saved.damaged.length ? `손상된 ${saved.damaged.length}개는 빠졌습니다.` : "",
      saved.deferred.length ? `중복 또는 저장 한도로 보류된 ${saved.deferred.length}개는 빠졌습니다.` : "",
    ].filter(Boolean).join(" ");
    return copyBeanText(text, "copyNotice", `내 원두 ${beans.length}개를 복사했습니다.`, detail);
  });
  $("copyDamagedBeans").addEventListener("click", () => {
    const { raw } = loadBeans();
    if (raw !== null) return copyBeanText(raw, "copyNotice", "손상된 저장 원문을 복사했습니다.");
  });
  $("copyDeferredBeans").addEventListener("click", () => {
    const { raw } = loadBeans();
    if (raw !== null) return copyBeanText(raw, "copyNotice", "보류된 항목을 포함한 저장 원문을 복사했습니다.");
  });
  window.addEventListener("storage", (event) => {
    if (![`coffee-${BEAN_KEY}`, `coffee-${LEGACY_BEAN_KEY}`, null].includes(event.key)) return;
    const saved = loadBeans();
    if (event.key === `coffee-${LEGACY_BEAN_KEY}` && !saved.legacy) return;
    if (document.body.dataset.view === "setup") refreshBeans(saved, picked("bean"));
    else beansChanged = true;
  });
}

async function init() {
  if (!$("stepHead")) {                                // 브라우저에 남은 옛 index.html 이 새 app.js 를 불렀다
    $("error").textContent = "앱이 새 버전으로 바뀌었습니다. 새로고침해 주세요.";
    $("error").hidden = false;
    return;
  }
  drawStatic();
  try {
    const response = await fetch("recipes.json");
    if (!response.ok) throw new Error(response.status);
    data = await response.json();
  } catch {
    $("error").textContent = "레시피를 불러오지 못했습니다. 연결을 확인하고 새로고침해 주세요.";
    $("error").hidden = false;
    return;
  }
  initGear();
  initBeans();
  initSetup();
  for (const id of ["voice", "beep"]) $(id).checked = store.get(id) !== false;
  setVoice();
  $("voice").addEventListener("change", setVoice);
  $("beep").addEventListener("change", () => store.set("beep", $("beep").checked));
  $("mute").addEventListener("click", () => { $("voice").checked = !$("voice").checked; setVoice(); });
  $("speed").addEventListener("click", () => {
    advance();
    setSpeed(SPEEDS[(SPEEDS.indexOf(speed) + 1) % SPEEDS.length]);
  });
  $("speed").setAttribute("aria-label", "시험용 배속");
  $("start").addEventListener("click", start);
  $("mainAction").addEventListener("click", mainAction);
  $("reset").addEventListener("click", () => (state === "done" || state === "ready" ? toSetup() : reset()));
  $("back").addEventListener("click", back);
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState !== "visible" || state !== "running") return;
    keepAwake(true);                                  // 화면을 벗어나면 잠금 방지가 풀린다
    sound.ctx?.resume().catch(() => {});
  });
  resumeSetup(false);
  setState("ready");
  setInterval(advance, 200);                          // 탭이 가려져 그리기가 멈춰도 안내는 계속한다
  requestAnimationFrame(loop);
}
init();
