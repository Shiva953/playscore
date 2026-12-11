/**
 * Fires once `active` has held continuously for `ms`; any moment of `!active` starts the wait over.
 * Privy can report `authenticated: false` for a moment mid-session (a token refresh): the app session is
 * dropped only if that lasts (B17).
 */
export class GraceTimer {
  private t: ReturnType<typeof setTimeout> | null = null;
  constructor(
    private ms: number,
    private fire: () => void
  ) {}
  update(active: boolean): void {
    if (!active) return this.cancel();
    this.t ??= setTimeout(() => {
      this.t = null;
      this.fire();
    }, this.ms);
  }
  cancel(): void {
    if (this.t) clearTimeout(this.t);
    this.t = null;
  }
}
