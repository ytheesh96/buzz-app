// The Plugins page's list row for plugins: the same markup and CSS-module
// classes as Settings' plugin rows (one button for the row, actions overlaid
// at its end), so a plugin's list reads as a sibling of the Plugins page.
import { isValidElement, type ReactNode } from "react";
import settings from "../../app/Settings.module.css";
import { ChoiceRow } from "../../shared/design-system/ui/ChoiceRow";
import type { PluginListRowProps } from "./contract";
import styles from "./ListRow.module.css";

const node = (value: unknown): ReactNode =>
  typeof value === "string" ||
  typeof value === "number" ||
  isValidElement(value) ||
  Array.isArray(value)
    ? (value as ReactNode)
    : undefined;

export function PluginListRow(props: PluginListRowProps) {
  const compact = props.density === "compact" ? "compact" : undefined;
  const onClick =
    typeof props.onClick === "function" ? props.onClick : undefined;
  const icon = node(props.icon);
  const actions = node(props.actions);
  const description = node(props.description);
  const meta = node(props.meta);
  const name = (
    <span className={settings.pluginName}>
      <span>{node(props.title)}</span>
      {node(props.badges)}
    </span>
  );
  const ariaLabel =
    typeof props["aria-label"] === "string" ? props["aria-label"] : undefined;
  const content = (
    <ChoiceRow
      leading={
        icon === undefined ? undefined : (
          <span
            className={`${settings.pluginIcon} ${styles.icon}`}
            aria-hidden="true"
          >
            {icon}
          </span>
        )
      }
      label={name}
      description={
        description === undefined && meta === undefined ? undefined : (
          <>
            {description !== undefined && (
              <span className={settings.pluginRowDescription}>
                {description}
              </span>
            )}
            {meta !== undefined && <span className={styles.meta}>{meta}</span>}
          </>
        )
      }
    />
  );
  const rowProps = {
    className: `${settings.pluginRow} ${styles.row}`,
    "data-enabled": props.muted === true ? false : undefined,
    "data-density": compact,
    "data-actions": actions === undefined ? "none" : undefined,
  };
  return (
    // The wrapper carries the group's divider, as on the Plugins page (the
    // row's own transparent border would hide it).
    <div data-buzz-plugin-list-row="">
      <article className={settings.plugin}>
        {onClick ? (
          <button
            type="button"
            {...rowProps}
            aria-label={ariaLabel}
            aria-current={props.selected === true ? true : undefined}
            onClick={() => onClick()}
          >
            {content}
          </button>
        ) : (
          <div {...rowProps} style={{ cursor: "default" }}>
            {content}
          </div>
        )}
        {actions !== undefined && (
          <div
            className={`${settings.pluginRowAction} ${styles.action}`}
            data-density={compact}
          >
            {actions}
          </div>
        )}
      </article>
    </div>
  );
}
