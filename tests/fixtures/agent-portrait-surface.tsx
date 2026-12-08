import { useState } from "react";
import { createRoot } from "react-dom/client";
import { AgentPortrait } from "../../src/bundled/agents/AgentCard";
import "../../src/shared/styles/globals.css";

const loadedPicture = "https://images.example/custom-agent-portrait.png";
const brokenPicture = "https://images.example/broken-agent-portrait.png";

function Fixture() {
  const [picture, setPicture] = useState(loadedPicture);
  return (
    <main style={{ padding: 40 }}>
      <button type="button" onClick={() => setPicture(brokenPicture)}>
        Use broken portrait
      </button>
      <section aria-label="Custom agent portrait">
        <div style={{ width: 96, height: 96 }}>
          <AgentPortrait agent={{ name: "Kettle", picture }} />
        </div>
      </section>
    </main>
  );
}

const root = document.getElementById("root");
if (root) createRoot(root).render(<Fixture />);
