export class WfExitError extends Error {
  readonly exitCode: number;
  readonly payload: Record<string, unknown>;

  constructor(message: string, exitCode: number, payload: Record<string, unknown> = {}) {
    super(message);
    this.name = "WfExitError";
    this.exitCode = exitCode;
    this.payload = payload;
  }
}
