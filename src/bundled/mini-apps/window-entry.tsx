import "../../shared/styles/globals.css";
import "@fontsource-variable/inter/wght.css";
import { createRoot } from "react-dom/client";
import { TooltipProvider } from "../../shared/design-system/ui/Tooltip";
import { AppWindow } from "./AppWindow";

const container = document.getElementById("root");
if (container)
  createRoot(container).render(
    <TooltipProvider>
      <AppWindow />
    </TooltipProvider>,
  );
