import { useEffect, useState } from "react";
import { Button } from "../../shared/design-system/ui/Button";
import { Field } from "../../shared/design-system/ui/Field";
import { InlineHeader } from "../../shared/design-system/ui/Header";
import { Input } from "../../shared/design-system/ui/Input";
import { CodeField } from "./fields";
import { CardPreview } from "./Cards";
import type { PreviewInput, PreviewResult } from "./preview";
import { samplePayload } from "./providers";
import styles from "./Webhooks.module.css";

function Preview({ expression, provider, sample, githubEvent }: PreviewInput) {
  const [result, setResult] = useState<PreviewResult>();
  useEffect(() => {
    // A draft can be expensive to evaluate. Keep it off the UI thread and
    // terminate obsolete work as soon as the user edits either input.
    let worker: Worker | undefined;
    let timeout: ReturnType<typeof setTimeout>;
    function stop() {
      clearTimeout(timeout);
      worker?.terminate();
    }
    function finish(next: PreviewResult) {
      stop();
      setResult(next);
    }
    const unavailable = () =>
      finish({ error: "Couldn’t load the card preview." });
    const timer = setTimeout(() => {
      try {
        worker = new Worker(new URL("./preview.worker.ts", import.meta.url), {
          type: "module",
        });
        worker.onmessage = ({ data }: MessageEvent<PreviewResult>) =>
          finish(data);
        worker.onerror = unavailable;
        timeout = setTimeout(
          () =>
            finish({
              error:
                "Preview timed out. Try a simpler expression or a smaller sample.",
            }),
          2000,
        );
        worker.postMessage({
          expression,
          provider,
          sample,
          githubEvent,
        } satisfies PreviewInput);
      } catch {
        unavailable();
      }
    }, 200);
    return () => {
      clearTimeout(timer);
      stop();
    };
  }, [expression, provider, sample, githubEvent]);

  if (!result) return null;
  return "error" in result ? (
    <p className={styles.error}>{result.error}</p>
  ) : (
    <CardPreview messageData={result.messageData} />
  );
}

export function MessageDataPreview({
  expression,
  provider,
  active = true,
}: {
  expression: string;
  provider: string;
  active?: boolean;
}) {
  const [sample, setSample] = useState(() =>
    JSON.stringify(samplePayload(provider), null, 2),
  );
  const [editing, setEditing] = useState(false);
  const [githubEvent, setGithubEvent] = useState("pull_request");
  if (!active || !expression.trim()) return null;
  return (
    <section className={styles.cardPreview} aria-label="Card preview">
      <InlineHeader
        level={4}
        title="Card preview"
        actions={
          <Button
            variant="link"
            size="text"
            aria-expanded={editing}
            onClick={() => setEditing(!editing)}
          >
            {editing ? "Hide sample payload" : "Edit sample payload"}
          </Button>
        }
      />
      <div className={styles.section}>
        {editing && provider === "github" && (
          <Field
            label="GitHub event name"
            description="Use the X-GitHub-Event header value. The preview adds the action from the sample payload."
          >
            <Input value={githubEvent} onValueChange={setGithubEvent} />
          </Field>
        )}
        {editing && (
          <CodeField
            label="Sample payload (JSON)"
            description="Used only for this preview. Buzz won’t save or send it."
            rows={6}
            value={sample}
            onChange={setSample}
          />
        )}
        <div aria-live="polite">
          <Preview
            expression={expression}
            provider={provider}
            sample={sample}
            githubEvent={githubEvent}
          />
        </div>
      </div>
    </section>
  );
}
