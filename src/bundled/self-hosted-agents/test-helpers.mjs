// For the plugins' tests: their code, and a component rendered in its own jsdom
// page, whose globals go back when the test finishes.
import assert from "node:assert/strict";
import fs from "node:fs";
import { JSDOM } from "jsdom";
import * as React from "react";
import { createRoot } from "react-dom/client";
import { onTestFinished } from "vitest";

const { act } = React;

export async function renderer() {
  const dom = new JSDOM("<!doctype html><div id=root></div>", {
    url: "https://buzz.test/",
  });
  const saved = new Map();
  for (const [key, value] of [
    ["window", dom.window],
    ["document", dom.window.document],
    ["navigator", dom.window.navigator],
    // Buzz's shared controls check these.
    ["HTMLElement", dom.window.HTMLElement],
    ["Element", dom.window.Element],
    ["Node", dom.window.Node],
    ["getComputedStyle", dom.window.getComputedStyle.bind(dom.window)],
    ["requestAnimationFrame", (fn) => setTimeout(() => fn(Date.now()), 0)],
    ["cancelAnimationFrame", (id) => clearTimeout(id)],
    ["IS_REACT_ACT_ENVIRONMENT", true],
  ]) {
    saved.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
    Object.defineProperty(globalThis, key, {
      value,
      configurable: true,
      writable: true,
    });
  }
  const container = dom.window.document.getElementById("root");
  const root = createRoot(container);
  let mounted = true;
  const unmount = () => {
    if (!mounted) return;
    mounted = false;
    act(() => root.unmount());
  };
  onTestFinished(() => {
    unmount();
    for (const [key, desc] of saved) {
      if (desc) Object.defineProperty(globalThis, key, desc);
      else delete globalThis[key];
    }
  });
  const flush = () =>
    act(async () => {
      for (let i = 0; i < 3; i++) await new Promise((r) => setTimeout(r, 0));
    });
  const buttons = () => [...container.querySelectorAll("button")];
  return {
    React,
    container,
    dom,
    act,
    flush,
    unmount,
    text: () => container.textContent,
    buttons: () => buttons().map((b) => b.textContent),
    labels: () => buttons().map((b) => b.getAttribute("aria-label")),
    async render(element) {
      await act(async () => root.render(element));
      await flush();
    },
    async click(label) {
      const button = [
        ...container.querySelectorAll('button, [role="switch"]'),
      ].find(
        (b) =>
          b.getAttribute("aria-label") === label || b.textContent === label,
      );
      assert.ok(
        button,
        `no button ${label}; have ${buttons().map((b) => b.getAttribute("aria-label") || b.textContent)}`,
      );
      await act(async () =>
        button.dispatchEvent(
          new dom.window.MouseEvent("click", { bubbles: true }),
        ),
      );
      await flush();
    },
    async select(label, value) {
      const el = container.querySelector(`select[aria-label="${label}"]`);
      assert.ok(el, `no select ${label}`);
      await act(async () => {
        const { set } = Object.getOwnPropertyDescriptor(
          dom.window.HTMLSelectElement.prototype,
          "value",
        );
        set.call(el, value);
        el.dispatchEvent(new dom.window.Event("change", { bubbles: true }));
      });
      await flush();
    },
  };
}

/** A bundled plugin's own code, for tests about what it must or must not contain. */
export function pluginSource(folder) {
  const dir = new URL(`../${folder}/`, import.meta.url);
  return fs
    .readdirSync(dir)
    .filter((name) => name.endsWith(".js"))
    .map((name) => fs.readFileSync(new URL(name, dir), "utf8"))
    .join("\n");
}
