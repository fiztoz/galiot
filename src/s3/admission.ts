/** Local API admission failure, distinct from any HTTP status returned by S3. */
export class ServerCapacityError extends Error {
  readonly reason = 'capacity';

  constructor(message: string) {
    super(message);
    this.name = 'ServerCapacityError';
  }
}

export type AdmissionFailureReason = ServerCapacityError['reason'];
