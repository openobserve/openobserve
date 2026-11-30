export interface IncidentWindow {
  start_us: number;
  end_us: number;
}

export function validWindow(window: IncidentWindow): boolean {
  return (
    Number.isSafeInteger(window.start_us) &&
    Number.isSafeInteger(window.end_us) &&
    window.start_us >= 0 &&
    window.end_us > window.start_us
  );
}
