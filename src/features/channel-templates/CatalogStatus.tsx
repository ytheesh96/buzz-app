import { LoadStatusIndicator } from "../../shared/LoadStatusIndicator";

/** A form's wait for the saved catalog (see useCatalogOutage): reconnecting
 * while recovery retries quietly, or the failure once there is one to show. */
export function CatalogStatus({
  error,
  className,
  onRetry,
}: {
  error: string | undefined;
  className?: string | undefined;
  onRetry(): void;
}) {
  return (
    <LoadStatusIndicator
      className={className}
      state={error ? "error" : "reconnecting"}
      label="Retry workspace defaults"
      reason={
        error ??
        "Reconnecting. Workspace defaults load when the connection is back."
      }
      onRetry={onRetry}
    />
  );
}
