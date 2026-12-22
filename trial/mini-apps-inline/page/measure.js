"use strict";
const wait = (ms) => new Promise((done) => setTimeout(done, ms));
const usage = async () => { const answer = heard("usage"); say("usage"); return (await answer).now; };
const middle = (list, part = 0.5) => [...list].sort((a, b) => a - b)[Math.floor((list.length - 1) * part)] ?? null;
const r = (value) => value == null ? null : Math.round(value * 10) / 10;

/** Counts pictures, costs and Buzz's own smoothness while `during` runs. */
async function watch(ms, during, probe = true) {
  const before = await usage();
  const began = performance.now();
  const took = [], gaps = [], between = [];
  let last = 0, on = true, frame = 0;
  view.onframe = (picture) => { took.push(picture.took); const now = performance.now(); if (frame) between.push(now - frame); frame = now; hook?.(picture); const { image: d, x, y } = picture; if (x + y === 0 && d.data[1] === 7) inside = d.data[0]; };
  let inside;
  const tick = (now) => { if (last) gaps.push(now - last); last = now; if (on) requestAnimationFrame(tick); };
  if (probe) requestAnimationFrame(tick);
  await Promise.all([wait(ms), during?.(() => performance.now() - began < ms)]);
  on = false;
  view.onframe = undefined;
  const spent = performance.now() - began;
  const after = await usage();
  const share = (name) => after[name] && before[name] ? r((after[name].ms - before[name].ms) / spent * 100) : null;
  return { insideFps: inside, fps: r(took.length / spent * 1000), frameGap95: r(middle(between, 0.95)), paintMs: r(middle(took)), paint95: r(middle(took, 0.95)),
    listFps: r(gaps.length / spent * 1000), listGap95: r(middle(gaps, 0.95)), listGapMax: r(Math.max(...gaps)),
    cpuBuzz: share("buzz"), cpuPage: share("page"), cpuBox: share("box"),
    mbBox: r(after.box?.mb), mbBoxPeak: r(after.box?.peak), mbBuzz: r(after.buzz.mb + after.page.mb) };
}
let hook;

/** From sending a pointer move to having painted the picture that shows it. */
async function delay(count, w, h) {
  const out = [];
  for (let i = 0; i < count; i++) {
    const x = 60 + Math.floor(Math.random() * (w - 80)), y = 60 + Math.floor(Math.random() * (h - 80));
    const seen = new Promise((done) => {
      const stop = setTimeout(() => done(null), 1000);
      hook = ({ image, x: left, y: top }) => {
        if (left > 2 || top > 2) return;
        const at = ((3 - top) * image.width + 3 - left) * 4, d = image.data;
        if (d[at] === (x & 255) && d[at + 1] === x >> 8 && d[at + 2] === (y & 255)) { clearTimeout(stop); done(performance.now()); }
      };
    });
    const sent = performance.now();
    view.order(`move ${x} ${y}`);
    const at = await seen;
    if (at) out.push(at - sent);
    await wait(40 + Math.random() * 30);
  }
  hook = undefined;
  return out;
}

const MEASURE = {
  /** What an open app costs while nobody touches it. Nothing else runs here. */
  async idle(query) {
    const spent = async (name) => {
      const from = view.frames, before = await usage(), began = performance.now();
      await wait(4000);
      const after = await usage(), took = performance.now() - began;
      const share = (who) => after[who] && before[who] ? r((after[who].ms - before[who].ms) / took * 100) : null;
      log({ name, pictures: view.frames - from, cpuBuzz: share("buzz"), cpuPage: share("page"), cpuBox: share("box"), mbBox: r(after.box?.mb), mbBuzz: r(after.buzz.mb + after.page.mb) });
    };
    await spent("no app");
    for (const app of ["still", "form"]) { await run(app, 640, 480); await wait(2000); await spent(app); }
  },
  /** The same animation as an ordinary part of Buzz's page, for comparison. */
  async plain() {
    const alone = await watch(2000);
    log({ name: `Buzz's page redrawing with no app @${devicePixelRatio}`, listFps: alone.listFps, listGap95: alone.listGap95 });
    const code = (await sample("anim")).match(/<script>([^]*)<\/script>/)[1];
    for (const [w, h] of [[640, 480], [640, 640]]) {
      const c = document.createElement("canvas");
      card.querySelector(".place").replaceChildren(c);
      const stop = new Function("c", "innerWidth", "innerHeight", "requestAnimationFrame", code);
      let on = true;
      stop(c, w, h, (step) => { if (on) requestAnimationFrame(step); });
      await wait(700);
      const { listFps, listGap95 } = await watch(2000);
      const { cpuBuzz, cpuPage } = await watch(2000, undefined, false);
      log({ name: `anim drawn by Buzz's own page ${w}x${h}@${devicePixelRatio}`, listFps, listGap95, cpuBuzz, cpuPage });
      on = false;
    }
  },
  /** Buzz while an app misbehaves, and how long Stop takes. */
  async hostile() {
    const scrolling = async (more) => { let i = 0; const from = list.scrollTop; while (more()) { i++; list.scrollTop = from + Math.sin(i / 25) * 120; view.order(`move ${i % 500} 100`); await new Promise(requestAnimationFrame); } };
    const show = (name, seen, more) => log({ name, buzzPictures: seen.listFps, listGap95: seen.listGap95, listGapMax: seen.listGapMax, appPictures: seen.fps, cpuBuzz: seen.cpuBuzz, cpuPage: seen.cpuPage, cpuBox: seen.cpuBox, mbBox: seen.mbBox, mbBuzz: seen.mbBuzz, ...more });
    show("nothing running", await watch(1500, scrolling));
    let stuck = false;
    listeners.add((event) => { if (event.kind === "stuck") stuck = event.stuck; });
    await run("loop", 640, 480);
    await wait(1500);
    const seen = await watch(4000, scrolling);
    const ended = heard("ended"), began = performance.now();
    document.getElementById("stop").click();
    const why = (await ended)?.why;
    show("endless loop", seen, { saidStuck: stuck, stopMs: r(performance.now() - began), why });
    const over = heard("ended", 12000);
    await run("memory", 640, 480);
    const from = performance.now();
    const flood = watch(4000, scrolling);
    const end = await over, after = performance.now() - from;
    show("memory flood", await flood, { endedAfterMs: r(after), why: end?.why });
  },
  async evil() {
    const scrolling = async (more) => { let i = 0; const from = list.scrollTop; while (more()) { i++; list.scrollTop = from + Math.sin(i / 25) * 120; await new Promise(requestAnimationFrame); } };
    for (const kind of ["unasked", "largest", "lines", "endless", "copied"]) {
      Object.assign(view, { live: true, shown: true, waiting: false, size: { w: 640, h: 480 }, fixed: false });
      const ended = heard("ended", 3500), began = performance.now();
      say("evil", kind);
      const seen = await watch(2500, scrolling);
      say("endevil");
      const end = await ended;
      log({ name: `taken-over box: ${kind}`, buzzPictures: seen.listFps, listGap95: seen.listGap95, listGapMax: seen.listGapMax, painted: seen.fps, cpuBuzz: seen.cpuBuzz, cpuPage: seen.cpuPage, mbBuzz: seen.mbBuzz, why: end?.why });
      await wait(200);
    }
  },
  async rects(query) {
    await run(query.get("app"), 640, 480);
    await wait(1500);
    view.onframe = ({ x, y, w, h }) => log(`${Math.round(performance.now())} ${x},${y} ${w}x${h}`);
    await wait(700);
  },
  /** app, w, h: pictures a second and what they cost. */
  async speed(query) {
    const w = Number(query.get("w")), h = Number(query.get("h")), app = query.get("app");
    const started = await run(app, w, h);
    await wait(800);
    if (!query.has("untouched")) for (const line of ["move 50 50", "button 272 1", "button 272 0"]) view.order(line);
    await wait(1200);
    const name = `${app} ${w}x${h}@${view.scale} ${view.transport}`;
    const drag = async (more) => { let i = 0; while (more()) { i++; view.order(`move ${(w / 2 + Math.sin(i / 20) * w / 3).toFixed(1)} ${(h / 2 + Math.cos(i / 33) * h / 3).toFixed(1)}`); await wait(8); } };
    const during = app === "chart" ? drag : undefined;
    const result = await watch(2500, during);
    // Processor time without the probe, which redraws Buzz's page by itself.
    const { cpuBuzz, cpuPage, cpuBox } = await watch(2500, during, false);
    Object.assign(result, { cpuBuzz, cpuPage, cpuBox });
    let latency = {};
    if (app === "chart") {
      view.onframe = (picture) => hook?.(picture);
      await wait(200);
      const all = await delay(30, w, h);
      latency = { delay50: r(middle(all)), delay95: r(middle(all, 0.95)), delayN: all.length };
    }
    log({ name, startMs: started?.ms, ...result, ...latency });
  },
  /** The list scrolls the whole time while the app draws. */
  async scroll(query) {
    const scrolling = async (more) => { let i = 0; const from = list.scrollTop; while (more()) { i++; list.scrollTop = from + Math.sin(i / 25) * 220; await new Promise(requestAnimationFrame); } };
    log({ name: "list scrolling, no app", ...(await watch(2500, scrolling)) });
    for (const [app, w, h] of [["still", 640, 480], ["anim", 640, 480], ["anim", 640, 640]]) {
      await run(app, w, h);
      await wait(700);
      for (const line of ["move 50 50", "button 272 1", "button 272 0"]) view.order(line);
      await wait(700);
      card.scrollIntoView({ block: "center" });
      log({ name: `list scrolling, ${app} ${w}x${h}@${view.scale}`, ...(await watch(2500, scrolling)) });
    }
    list.scrollTop = 0;
    await wait(700);
    log({ name: "anim scrolled out of sight", ...(await watch(2500)) });
    card.scrollIntoView({ block: "center" });
    await wait(300);
    log({ name: "anim back in sight", ...(await watch(1500)) });
  },
};
