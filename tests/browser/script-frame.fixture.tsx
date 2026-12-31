import { useState } from "react";
import { createRoot } from "react-dom/client";
import { createBrowserHistory } from "../../src/features/navigation/browser-history";
import { ScriptFrame } from "../../src/features/plugin-ui/ScriptFrame";

// Two unrelated plugins' frames: one draws a chart, one works out a sum.
const chart = `
  const bar = document.createElement("button");
  bar.textContent = "Bars: 0";
  document.body.append(bar);
  bar.onclick = () => port.postMessage({ picked: bar.textContent });
  port.onmessage = ({ data }) => { bar.textContent = "Bars: " + data.bars; };
`;

const attempts = `
  const results = {};
  const attempt = async (name, run) => {
    const silent = new Promise((ok) => setTimeout(ok, 1000, "silent"));
    try {
      const result = await Promise.race([run(), silent]);
      results[name] = result === "silent" ? result : result === false ? "refused" : "allowed";
    }
    catch { results[name] = "refused"; }
  };
  port.onmessage = async ({ data: address }) => {
    await attempt("plain code", () => new Function("return true")());
    await attempt("page", () => parent.document.title);
    await attempt("localStorage", () => localStorage.length);
    await attempt("sessionStorage", () => sessionStorage.length);
    await attempt("cookies", () => document.cookie);
    await attempt("fetch", () => fetch(address + "fetch"));
    await attempt("module", () => import(address + "module.js"));
    await attempt("worker", () => new Promise((ok, no) => {
      const worker = new Worker(URL.createObjectURL(new Blob(["postMessage(1)"])));
      worker.onmessage = ok; worker.onerror = no;
    }));
    const image = (src) => new Promise((ok, no) => {
      const image = new Image(); image.onload = ok; image.onerror = no;
      image.src = src;
    });
    await attempt("image", () => image(address + "image"));
    await attempt("image it holds", () => image("data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7"));
    await attempt("popup", () => open(address + "popup") !== null);
    await attempt("peer connection", () => "RTCPeerConnection" in globalThis);
    // A nested empty document would bring its own copy of every constructor.
    await attempt("nested frame's window", () => {
      const nested = document.body.appendChild(document.createElement("iframe"));
      return Boolean(nested.contentWindow.RTCPeerConnection);
    });
    // The frame shares the app page's history. Zero and "" suit every method.
    for (const name of ["back", "forward", "go", "pushState", "replaceState"])
      await attempt("history." + name, () => History.prototype[name].call(history, 0, ""));
    await attempt("navigation", () => navigation.navigate("#here"));
    // It would drop the page's own listeners, which keep the link menu closed.
    await attempt("document.open", () => document.open());
    await attempt("link menu", () => document.body.dispatchEvent(
      new MouseEvent("contextmenu", { bubbles: true, cancelable: true })));
    port.postMessage(results);
  };
`;

const leaving = `port.onmessage = ({ data }) => { location.href = data; };`;
const fragments = `
  for (const name of ["#a", "#b", "#c"]) location.hash = name;
  port.postMessage("moved");
`;
const noise = `parent.postMessage("from the script", "*"); port.postMessage("ran");`;
// Keeps asking for the keyboard, as it may after one press.
const grabbing = `
  const field = document.body.appendChild(document.createElement("input"));
  field.oninput = () => port.postMessage({ typed: field.value });
  setInterval(() => field.focus(), 5);
`;
// The first message ends the frame while the rest are still on their way.
const parting = `
  parent.postMessage({ scriptFrame: "failed" }, "*");
  for (let i = 0; i < 5; i++) parent.postMessage("from the script", "*");
`;

function App() {
  const [log, setLog] = useState<string[]>([]);
  const [code, setCode] = useState(chart);
  const [interactive, setInteractive] = useState<boolean>();
  const add = (line: string) => setLog((lines) => [...lines, line]);
  const [port, setPort] = useState<MessagePort>();
  Object.assign(window, {
    run: (name: keyof typeof scripts) => setCode(scripts[name]),
    interact: setInteractive,
    post: (message: unknown) => port?.postMessage(message),
  });
  return (
    <>
      <div style={{ width: 400, height: 200 }}>
        <ScriptFrame
          title="Example script"
          code={code}
          interactive={interactive}
          url="https://frame.example.org/script"
          onConnect={(next) => {
            setPort(next);
            add("connected");
            next.onmessage = ({ data }) => add(JSON.stringify(data));
            return () => {
              add("disconnected");
              if (code === leaving) throw new Error("The cleanup failed");
            };
          }}
          onFailure={(reason) => add(`failed: ${reason}`)}
        />
      </div>
      <input aria-label="Outside" />
      <output>{log.join("\n")}</output>
    </>
  );
}
const scripts = {
  chart,
  attempts,
  leaving,
  fragments,
  noise,
  parting,
  grabbing,
  broken: "throw 1",
};

window.addEventListener("message", (event) => {
  if (event.data === "from the script") document.title = "Overheard";
});
Object.assign(window, { visits: createBrowserHistory(window) });
createRoot(document.getElementById("root") as HTMLElement).render(<App />);
