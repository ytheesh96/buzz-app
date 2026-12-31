import type { RelayEvent } from "../src/features/relay/events";
import type { SidebarCoordinate } from "../src/features/relay/sidebar-preferences";

export const SIDEBAR_REQUEST_BYTES: number;
export const SIDEBAR_PLAINTEXT_BYTES: number;
export const SIDEBAR_EVENT_BYTES: number;
export const SIDEBAR_UPLOAD_SLOTS: number;
export const SIDEBAR_UPLOAD_MS: number;

export function isSidebarEvent(event: unknown): boolean;
export function validateSidebarPayload(
  coordinate: SidebarCoordinate,
  value: unknown,
): void;
export function decodeSidebar(
  events: readonly RelayEvent[],
  secret: Uint8Array,
): Record<string, unknown>;
export function signSidebar(
  raw: {
    coordinate: SidebarCoordinate;
    payload: unknown;
    createdAt: number;
  },
  secret: Uint8Array,
): RelayEvent;
export function admitSidebar(
  event: RelayEvent,
  secret: Uint8Array,
): SidebarCoordinate;
