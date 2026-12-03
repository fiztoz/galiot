/** Shared, synchronous veto for an in-app reload. No data is carried by the event. */
export const BEFORE_APP_RELOAD = 'galiot-before-app-reload';

export function canReloadApp(): boolean {
  return window.dispatchEvent(new window.Event(BEFORE_APP_RELOAD, { cancelable: true }));
}
