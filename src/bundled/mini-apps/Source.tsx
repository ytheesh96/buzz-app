import { IconButton } from "../../shared/design-system/ui/IconButton";
import { CheckIcon, CopyIcon } from "../../shared/design-system/icons";
import { writeClipboardText } from "../../shared/clipboard";
import { useCopyFeedback } from "../../shared/CopyFeedback";
import styles from "./MiniApp.module.css";

/** The app's code, as text. */
export function Source({ code }: { code: string }) {
  const { copied, copy, status } = useCopyFeedback();
  return (
    <div className={styles.source}>
      {/* biome-ignore lint/a11y/noNoninteractiveTabindex: it scrolls */}
      <pre tabIndex={0}>{code}</pre>
      <span className={styles.copy}>
        <IconButton
          aria-label="Copy code"
          title="Copy code"
          icon={copied ? <CheckIcon size={16} /> : <CopyIcon size={16} />}
          onClick={() => void copy(() => writeClipboardText(code))}
        />
        {status}
      </span>
    </div>
  );
}
