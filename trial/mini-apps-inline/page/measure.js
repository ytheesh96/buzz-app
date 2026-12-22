"use strict";
const wait = (ms) => new Promise((done) => setTimeout(done, ms));
const usage = async () => { const answer = heard("usage"); say("usage"); return (await answer).now; };
const middle = (list, part = 0.5) => [...list].sort((a, b) => a - b)[Math.floor((list.length - 1) * part)] ?? null;
const r = (value) => value == null ? null : Math.round(value * 10) / 10;

/** Counts pictures, costs and Buzz's own smoothness while `during` runs. */
async function watch(ms, during) {
  const before = await usage();
  const began = performance.now();
  const took = [], gaps = [], between = [];
  let last = 0, on = true, frame = 0;
  view.onframe = (picture) => { took.push(picture.took); const now = performance.now(); if (frame) between.push(now - frame); frame = now; hook?.(picture); };
  const tick = (now) => { if (last) gaps.push(now - last); last = now; if (on) requestAnimationFrame(tick); };
  requestAnimationFrame(tick);
  await Promise.all([wait(ms), during?.(() => performance.now() - began < ms)]);
  on = false;
  view.onframe = undefined;
  const spent = performance.now() - began;
  const after = await usage();
  const share = (name) => after[name] && before[name] ? r((after[name].ms - before[name].ms) / spent * 100) : null;
  return { fps: r(took.length / spent * 1000), frameGap95: r(middle(between, 0.95)), paintMs: r(middle(took)), paint95: r(middle(took, 0.95)),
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
  /** app, w, h: pictures a second and what they cost. */
  async speed(query) {
    const w = Number(query.get("w")), h = Number(query.get("h")), app = query.get("app");
    const started = await run(app, w, h);
    await wait(1200);
    const name = `${app} ${w}x${h}@${view.scale} ${view.transport}`;
    const drag = async (more) => { let i = 0; while (more()) { i++; view.order(`move ${(w / 2 + Math.sin(i / 20) * w / 3).toFixed(1)} ${(h / 2 + Math.cos(i / 33) * h / 3).toFixed(1)}`); await wait(8); } };
    const result = await watch(3000, app === "chart" ? drag : undefined);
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
      await wait(1000);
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
