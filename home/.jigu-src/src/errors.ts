export class JiguExitError extends Error {
  readonly exitCode: number;
  readonly payload: Record<string, unknown>;

  constructor(message: string, exitCode: number, payload: Record<string, unknown> = {}) {
    super(message);
    this.name = "JiguExitError";
    this.exitCode = exitCode;
    this.payload = payload;
  }
}
