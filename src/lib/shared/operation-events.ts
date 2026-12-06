/** A single-operation, read-only worker SSE URL; obtain a new ticket on reconnect. */
export type OperationEventTicket = {
  url: string;
  /** Unix epoch milliseconds. Applies to opening the connection, not its lifetime. */
  expiresAt: number;
  operationId: string;
};
