import {
  createContext,
  useContext,
  useId,
  useState,
  type ReactNode,
} from "react";
import { ArrowUpRightIcon } from "../../shared/design-system/icons";
import { Badge } from "../../shared/design-system/ui/Badge";
import { Button } from "../../shared/design-system/ui/Button";
import { ContentCardSection } from "../../shared/design-system/ui/ContentCard";
import { ActionButton } from "./ActionButton";
import type {
  Accent,
  CardBlock,
  CardIcon,
  CardLayout,
  UserAction,
} from "./card-layout";
import { decodeCard, type Message } from "./message-data";
import type { ActionFailure } from "./user-actions";
import datadogDarkIcon from "./vendor/datadog-white.svg";
import datadogIcon from "./vendor/datadog-purple.svg";
import pagerDutyIcon from "./vendor/pagerduty.svg";
import styles from "./Webhooks.module.css";

type Tone = Exclude<Accent, "neutral">;

const cardIcons: Record<
  CardIcon,
  { light: string; dark?: string | undefined }
> = {
  pagerduty: { light: pagerDutyIcon },
  datadog: { light: datadogIcon, dark: datadogDarkIcon },
};

export type RunUserAction = (
  message: Message,
  action: UserAction,
) => Promise<ActionFailure | undefined> | false;

type Delivery = { message: Message; run?: RunUserAction | undefined };
// Only channel cards have a delivery. A preview has no navigation or actions.
const CardDelivery = createContext<Delivery | undefined>(undefined);

type LinkedTextProps = {
  text: string;
  url?: string | undefined;
  actionLabel?: string | undefined;
};

function LinkedText({
  text,
  url,
  actionLabel,
  children,
}: LinkedTextProps & { children?: ReactNode }) {
  const preview = !useContext(CardDelivery);
  if (!url) return text;
  const host = new URL(url).hostname;
  return (
    <a
      href={preview ? undefined : url}
      title={actionLabel ? `${host} · ${actionLabel}` : host}
      target="_blank"
      rel="noopener noreferrer"
    >
      {text}
      {children}
    </a>
  );
}

function CardHeader({
  icon,
  text,
  reference,
  status,
  tone,
}: Extract<CardBlock, { type: "header" }> & { tone?: Tone | undefined }) {
  const images = icon && cardIcons[icon];
  return (
    <header className={styles.header}>
      <div className={styles.source}>
        {images && (
          <img
            className={styles.icon}
            data-icon={icon}
            data-icon-mode={images.dark ? "light" : undefined}
            src={images.light}
            alt=""
          />
        )}
        {images?.dark && (
          <img
            className={styles.icon}
            data-icon={icon}
            data-icon-mode="dark"
            src={images.dark}
            alt=""
          />
        )}
        <span>{text}</span>
      </div>
      {status && (
        <span className={styles.status}>
          <Badge tone={tone ?? "neutral"} truncate title={status}>
            {status}
          </Badge>
        </span>
      )}
      {reference && <span className={styles.reference}>{reference}</span>}
    </header>
  );
}

function Title(props: LinkedTextProps) {
  return (
    <p className={styles.title}>
      <LinkedText {...props}>
        <ArrowUpRightIcon size={16} aria-hidden="true" />
      </LinkedText>
    </p>
  );
}

function ExpandableText({ text }: { text: string }) {
  const [expanded, setExpanded] = useState(false);
  const descriptionId = useId();
  const preview = text.split("\n", 7).join("\n").slice(0, 420).trimEnd();
  const truncated = preview.length < text.length;
  return (
    <div>
      <div id={descriptionId} className={styles.description}>
        {expanded || !truncated ? text : `${preview}…`}
      </div>
      {truncated && (
        <Button
          variant="link"
          size="text"
          aria-expanded={expanded}
          aria-controls={descriptionId}
          onClick={() => setExpanded((value) => !value)}
        >
          {expanded ? "Show less" : "Show more"}
        </Button>
      )}
    </div>
  );
}

function Details({ items }: Extract<CardBlock, { type: "fields" }>) {
  return (
    <dl className={styles.details}>
      {items.map((item, index) => (
        // biome-ignore lint/suspicious/noArrayIndexKey: Fields have no identity beyond position.
        <div key={index}>
          <dt>{item.label}</dt>
          <dd>
            <LinkedText text={item.value} url={item.url} />
          </dd>
        </div>
      ))}
    </dl>
  );
}

function ActionLink({ label, url }: { label: string; url: string }) {
  const preview = !useContext(CardDelivery);
  const content = (
    <>
      <span className={styles.actionLabel}>{label}</span>
      <ArrowUpRightIcon size={16} aria-hidden="true" />
    </>
  );
  return (
    <div className={styles.actionLink}>
      {preview ? (
        <Button size="sm" disabled>
          {content}
        </Button>
      ) : (
        <Button
          size="sm"
          nativeButton={false}
          role="link"
          render={
            <a
              href={url}
              title={new URL(url).hostname}
              target="_blank"
              rel="noopener noreferrer"
            />
          }
        >
          {content}
        </Button>
      )}
    </div>
  );
}

function LayoutBlock({
  block,
  titleAction,
  tone,
}: {
  block: CardBlock;
  titleAction?: string | undefined;
  tone?: Tone | undefined;
}) {
  const delivery = useContext(CardDelivery);
  const run = delivery?.run;
  switch (block.type) {
    case "header":
      return <CardHeader {...block} tone={tone} />;
    case "title":
      return (
        <Title text={block.text} url={block.url} actionLabel={titleAction} />
      );
    case "text":
      return <ExpandableText key={block.text} text={block.text} />;
    case "fields":
      return <Details {...block} />;
    case "context":
      return <p className={styles.context}>{block.items.join(" · ")}</p>;
    case "divider":
      return <hr className={styles.divider} />;
    case "actions":
      return (
        <div className={styles.actions}>
          {block.items.map((item, index) =>
            "url" in item ? (
              <ActionLink
                // biome-ignore lint/suspicious/noArrayIndexKey: Actions have no identity beyond position.
                key={index}
                label={item.label}
                url={item.url}
              />
            ) : (
              <ActionButton
                // biome-ignore lint/suspicious/noArrayIndexKey: Actions have no identity beyond position.
                key={index + JSON.stringify(item.action)}
                label={item.label}
                name={`${item.label} ${item.target}`}
                {...(delivery
                  ? {
                      id: `${delivery.message.id}:${JSON.stringify(item.action)}`,
                      revision: delivery.message.editId ?? delivery.message.id,
                      run: run && (() => run(delivery.message, item.action)),
                    }
                  : { preview: true as const })}
              />
            ),
          )}
        </div>
      );
  }
}

// A simple notification can repeat its title URL as its only action. Keep the
// action's wording on the link and give keyboard users one stop for the incident.
function titleActionLabel(blocks: readonly CardBlock[]) {
  const [header, title] = blocks;
  const actions = blocks.at(-1);
  if (
    header?.type !== "header" ||
    title?.type !== "title" ||
    !title.url ||
    !blocks.slice(2, -1).every((block) => block.type === "fields") ||
    actions?.type !== "actions" ||
    actions.items.length !== 1
  )
    return;
  const [link] = actions.items;
  if (link && "url" in link && link.url === title.url) return link.label;
}

export function Card({
  layout,
  delivery,
}: {
  layout: CardLayout;
  delivery?: Delivery;
}) {
  const header = layout.blocks.find((block) => block.type === "header");
  const tone = layout.accent === "neutral" ? undefined : layout.accent;
  const titleAction = titleActionLabel(layout.blocks);
  const blocks = titleAction ? layout.blocks.slice(0, -1) : layout.blocks;
  return (
    <CardDelivery value={delivery}>
      <ContentCardSection
        aria-label={layout.label ?? header?.text ?? "Integration card"}
      >
        <div
          className={styles.card}
          data-tone={tone}
          data-settled={layout.settled || undefined}
        >
          {blocks.map((block, index) => (
            <LayoutBlock
              // biome-ignore lint/suspicious/noArrayIndexKey: Blocks have no identity beyond position.
              key={index}
              block={block}
              titleAction={titleAction}
              tone={tone}
            />
          ))}
        </div>
      </ContentCardSection>
    </CardDelivery>
  );
}

export function CardPreview({ messageData }: { messageData: string }) {
  const card = decodeCard(messageData);
  if (!card)
    return (
      <p className={styles.help}>
        This sample didn’t produce a supported card. Check the schema, version
        and payload.
      </p>
    );
  return <Card layout={card.layout} />;
}
