export interface DesktopInstanceAuthority {
  readonly focusPrimaryWindow: () => void;
  readonly onSecondInstance: (listener: () => void) => void;
  readonly quit: () => void;
  readonly requestLock: () => boolean;
}

export function establishSingleInstance(
  authority: DesktopInstanceAuthority,
): boolean {
  if (!authority.requestLock()) {
    authority.quit();
    return false;
  }
  authority.onSecondInstance(() => authority.focusPrimaryWindow());
  return true;
}
