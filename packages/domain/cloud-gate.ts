/**
 * The switch that lets a Kiln Cloud remote request write on this machine, held by the desktop's main process and read by the
 * backend worker (domain/cloud-operations.ts). No file system, no network: shared memory only, so it can be imported by both.
 *
 * The main process owns a `RemoteWriteController` and hands its `buffer` (a SharedArrayBuffer) to the worker when it starts it.
 * The worker reads it (`sharedGate`) and makes one kind of write: using a ticket up (`consume`), which can only clear the slot that
 * still holds exactly that ticket. It can never issue, restore or extend one. Without a buffer the worker uses `closedGate` and every
 * remote write is refused: that is the default, and what the CLI and every test that doesn't open a gate get.
 *
 * - Slot 0 is the epoch: 0 while remote writes are off, otherwise the value `open()` chose. `open()` never reuses a value, so
 *   closing and opening again (disable and enable, sign out and in, disconnect and reconnect, another account or library)
 *   invalidates every proposal and ticket issued before, including calls already queued in the worker.
 * - Slots 1..SLOTS hold tickets: one per write the main process is about to ask for, issued only after the person confirmed and
 *   a fresh online claim succeeded. Revoking a ticket stops that one write at once. A ticket is single use: the worker uses it up
 *   under the library lock immediately before it records the write and stages anything, and withdraws it when the call it came
 *   with ends any other way, so it can never authorize a second operation. Ticket values come from a counter, not the slot, and
 *   are not reissued until it wraps after 2^31 tickets, so a stale `revoke` or `consume` can't clear a slot since given to another
 *   write.
 *
 * The renderer never sees the buffer or a ticket: tickets go from the main process straight into its worker call.
 */
export const GATE_SLOTS = 32;
export const GATE_BYTES = (1 + GATE_SLOTS) * Int32Array.BYTES_PER_ELEMENT;

/** One write's authorization: the epoch it was issued under, its slot and the value the main process put there. */
export type GateTicket = { epoch: number; slot: number; ticket: number; startBy?: number };

/** The worker's view: it reads, and uses up a ticket it was handed. */
export interface RemoteWriteGate {
  /** The current epoch; 0 while remote writes are off. */
  epoch(): number;
  /** Whether this ticket is still authorized: its epoch is current and its slot still holds it. */
  holds(ticket: GateTicket): boolean;
  /**
   * Uses this ticket up: true only when it was still authorized and is now cleared, atomically (compare-and-exchange from its own
   * value to 0, the epoch read again after), so two calls can never both succeed for one ticket. Anything else is false and
   * changes nothing that belongs to another ticket.
   */
  consume(ticket: GateTicket): boolean;
}

/** Remote writes off. The worker's default when the main process gave it no gate. */
export const closedGate: RemoteWriteGate = Object.freeze({ epoch: () => 0, holds: () => false, consume: () => false });

const isInt = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value);
const wellFormed = (t: GateTicket) => Boolean(t) && isInt(t.epoch) && isInt(t.slot) && isInt(t.ticket) && t.epoch !== 0 && t.ticket !== 0 && t.slot >= 0 && t.slot < GATE_SLOTS;

/** The worker side of a main-process controller's buffer. Anything other than a buffer of the right size is a closed gate. */
export function sharedGate(buffer: unknown): RemoteWriteGate {
  if (!(typeof SharedArrayBuffer !== 'undefined' && buffer instanceof SharedArrayBuffer) || buffer.byteLength !== GATE_BYTES) return closedGate;
  const view = new Int32Array(buffer);
  return Object.freeze({
    epoch: () => Atomics.load(view, 0),
    holds: (t: GateTicket) => wellFormed(t) && Atomics.load(view, 0) === t.epoch && Atomics.load(view, 1 + t.slot) === t.ticket,
    // `close()` stores epoch 0 before clearing the slots, so an epoch still current after the exchange means the gate was open when
    // the ticket was taken.
    consume: (t: GateTicket) => wellFormed(t) && Atomics.load(view, 0) === t.epoch
      && Atomics.compareExchange(view, 1 + t.slot, t.ticket, 0) === t.ticket && Atomics.load(view, 0) === t.epoch,
  });
}

/** The main process's side: the only one that opens, closes, issues or revokes. */
export class RemoteWriteController {
  readonly buffer = new SharedArrayBuffer(GATE_BYTES);
  private readonly view = new Int32Array(this.buffer);
  private epochs = 0;
  private tickets = 0;

  /** The current epoch; 0 while closed. */
  get epoch() { return Atomics.load(this.view, 0); }
  /** A read-only gate on this buffer, for the main process's own checks (and tests). */
  reader(): RemoteWriteGate { return sharedGate(this.buffer); }

  /** Allows remote proposals under a new epoch. Every earlier proposal and ticket stays invalid. */
  open(): number {
    this.clearSlots();
    this.epochs = this.epochs >= 0x7fffffff ? 1 : this.epochs + 1;
    Atomics.store(this.view, 0, this.epochs);
    return this.epochs;
  }
  /** Stops every remote write now: proposals waiting for confirmation, tickets issued and calls queued in the worker. */
  close() {
    Atomics.store(this.view, 0, 0);
    this.clearSlots();
  }
  /** Authorizes one write under the current epoch. Refused while closed or when every slot is in use. */
  issue(startBy?: number): GateTicket {
    const epoch = this.epoch;
    if (!epoch) throw new Error('Remote writes are off.');
    for (let slot = 0; slot < GATE_SLOTS; slot++) {
      this.tickets = this.tickets >= 0x7fffffff ? 1 : this.tickets + 1;
      if (Atomics.compareExchange(this.view, 1 + slot, 0, this.tickets) === 0) return { epoch, slot, ticket: this.tickets, ...(startBy === undefined ? {} : { startBy }) };
    }
    throw new Error('Too many remote writes are waiting.');
  }
  /**
   * Withdraws one ticket (a cancelled prompt, a failed claim) or frees its slot once the write has answered. Harmless after the
   * worker used it up: only a slot still holding this very ticket is cleared, never one issued since.
   */
  revoke(ticket: GateTicket) {
    if (isInt(ticket?.slot) && isInt(ticket.ticket) && ticket.ticket !== 0 && ticket.slot >= 0 && ticket.slot < GATE_SLOTS) Atomics.compareExchange(this.view, 1 + ticket.slot, ticket.ticket, 0);
  }
  private clearSlots() { for (let slot = 0; slot < GATE_SLOTS; slot++) Atomics.store(this.view, 1 + slot, 0); }
}
