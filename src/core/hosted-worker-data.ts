import {
  assertHostedOperatorBindingCurrent,
  type HostedOperatorRouteBinding
} from "./hosted-operator-binding.js";
import type { HostedWorkerControlMessage } from "./hosted-worker-channel.js";
import type { HostedWorkerRegistry } from "./hosted-worker.js";
import {
  HostedLatestFrameBridge,
  parseHostedEphemeralFrame,
  type HostedEphemeralFrame
} from "./hosted-latest-frame-bridge.js";

export const HOSTED_WORKER_DATA_PROTOCOL_VERSION = 1 as const;

export type HostedHumanInput =
  | { kind: "tap"; x: number; y: number }
  | { kind: "scroll"; deltaY: number }
  | { kind: "text"; text: string }
  | { kind: "key"; key: string };

export interface HostedWorkerInputEnvelope {
  version: typeof HOSTED_WORKER_DATA_PROTOCOL_VERSION;
  type: "human_input";
  interventionId: string;
  epoch: number;
  workerGeneration: number;
  input: HostedHumanInput;
}


export interface HostedWorkerFrameEnvelope {
  version: typeof HOSTED_WORKER_DATA_PROTOCOL_VERSION;
  type: "frame";
  interventionId: string;
  epoch: number;
  workerGeneration: number;
  frame: HostedEphemeralFrame;
}

export class HostedWorkerFrameError extends Error {
  constructor(
    public readonly code:
      | "HOSTED_WORKER_FRAME_INVALID"
      | "HOSTED_WORKER_FRAME_STALE_ROUTE",
    message: string
  ) {
    super(message);
    this.name = "HostedWorkerFrameError";
  }
}

export interface HostedHumanInputPeer {
  /** Resolve only after the worker generation gate accepted and applied this exact input. */
  sendInput(message: Readonly<HostedWorkerInputEnvelope>): void | Promise<void>;
}

export class HostedHumanInputError extends Error {
  constructor(
    public readonly code:
      | "HOSTED_INPUT_INVALID"
      | "HOSTED_INPUT_BUSY"
      | "HOSTED_INPUT_CLOSED"
      | "HOSTED_INPUT_TRANSPORT_FAILURE"
      | "HOSTED_INPUT_STALE_ROUTE",
    message: string
  ) {
    super(message);
    this.name = "HostedHumanInputError";
  }
}

const MAX_TEXT_BYTES = 4 * 1024;
const MAX_KEY_BYTES = 64;
const MAX_SCROLL_DELTA = 2_000;

function utf8Bytes(value: string): number {
  return new TextEncoder().encode(value).byteLength;
}

function exactKeys(value: object, allowed: readonly string[]): boolean {
  const keys = Object.keys(value);
  return keys.length === allowed.length && keys.every((key) => allowed.includes(key));
}

export function parseHostedHumanInput(value: unknown): HostedHumanInput {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new HostedHumanInputError("HOSTED_INPUT_INVALID", "Invalid hosted Human input");
  }
  const record = value as Record<string, unknown>;
  switch (record.kind) {
    case "tap":
      if (!exactKeys(record, ["kind", "x", "y"])
        || typeof record.x !== "number" || !Number.isFinite(record.x) || record.x < 0 || record.x > 1
        || typeof record.y !== "number" || !Number.isFinite(record.y) || record.y < 0 || record.y > 1) {
        throw new HostedHumanInputError("HOSTED_INPUT_INVALID", "Invalid hosted tap input");
      }
      return { kind: "tap", x: record.x, y: record.y };
    case "scroll":
      if (!exactKeys(record, ["kind", "deltaY"])
        || !Number.isInteger(record.deltaY)
        || Number(record.deltaY) < -MAX_SCROLL_DELTA
        || Number(record.deltaY) > MAX_SCROLL_DELTA) {
        throw new HostedHumanInputError("HOSTED_INPUT_INVALID", "Invalid hosted scroll input");
      }
      return { kind: "scroll", deltaY: record.deltaY as number };
    case "text":
      if (!exactKeys(record, ["kind", "text"])
        || typeof record.text !== "string"
        || utf8Bytes(record.text) > MAX_TEXT_BYTES) {
        throw new HostedHumanInputError("HOSTED_INPUT_INVALID", "Invalid hosted text input");
      }
      return { kind: "text", text: record.text };
    case "key":
      if (!exactKeys(record, ["kind", "key"])
        || typeof record.key !== "string"
        || record.key.length === 0
        || utf8Bytes(record.key) > MAX_KEY_BYTES) {
        throw new HostedHumanInputError("HOSTED_INPUT_INVALID", "Invalid hosted key input");
      }
      return { kind: "key", key: record.key };
    default:
      throw new HostedHumanInputError("HOSTED_INPUT_INVALID", "Invalid hosted Human input");
  }
}

/**
 * Control-plane Human-input bridge. It has no retry queue: at most one input is in flight, a second
 * concurrent input fails closed, and transport failure closes the bridge. The worker generation is
 * carried in every envelope and revalidated again by HostedWorkerRouteGate on the worker.
 */
export class HostedHumanInputBridge {
  readonly #binding: HostedOperatorRouteBinding;
  #busy = false;
  #closed = false;

  constructor(
    binding: HostedOperatorRouteBinding,
    private readonly registry: HostedWorkerRegistry,
    private readonly currentOperator: () => unknown,
    private readonly peer: HostedHumanInputPeer
  ) {
    this.#binding = {
      operator: { ...binding.operator },
      worker: { ...binding.worker }
    };
  }

  async dispatch(value: unknown): Promise<void> {
    if (this.#closed) {
      throw new HostedHumanInputError("HOSTED_INPUT_CLOSED", "Hosted Human input bridge is closed");
    }
    if (this.#busy) {
      throw new HostedHumanInputError("HOSTED_INPUT_BUSY", "Hosted Human input is already in flight");
    }
    const input = parseHostedHumanInput(value);
    assertHostedOperatorBindingCurrent(this.#binding, this.currentOperator(), this.registry);

    this.#busy = true;
    try {
      await this.peer.sendInput({
        version: HOSTED_WORKER_DATA_PROTOCOL_VERSION,
        type: "human_input",
        interventionId: this.#binding.worker.interventionId,
        epoch: this.#binding.worker.epoch,
        workerGeneration: this.#binding.worker.workerGeneration,
        input
      });
    } catch (error) {
      if (error instanceof HostedHumanInputError && error.code === "HOSTED_INPUT_STALE_ROUTE") {
        throw error;
      }
      this.#closed = true;
      throw new HostedHumanInputError(
        "HOSTED_INPUT_TRANSPORT_FAILURE",
        "Hosted Human input transport failed"
      );
    } finally {
      this.#busy = false;
    }
  }

  close(): void {
    this.#closed = true;
  }
}

interface WorkerRouteState {
  active: boolean;
  interventionId: string;
  epoch: number;
  workerGeneration: number;
}

/**
 * Worker-side generation gate for one authenticated outbound control channel.
 *
 * Worker/principal identity is established by the authenticated channel outside peer messages.
 * Control `bind`/`revoke` messages create only exact generation-scoped route admission. Human input
 * envelopes are applied exactly once by the caller and are never queued/replayed by this gate.
 */
/**
 * Control-plane ingress for worker-originated frames.
 *
 * The worker cannot assert its identity in a frame message. The envelope carries only the
 * generation-scoped route tuple; the control plane compares it with the already-authenticated
 * HostedOperatorRouteBinding before forwarding the frame to the latest-only operator bridge.
 */
export class HostedWorkerFrameIngress {
  readonly #binding: HostedOperatorRouteBinding;

  constructor(
    binding: HostedOperatorRouteBinding,
    private readonly registry: HostedWorkerRegistry,
    private readonly currentOperator: () => unknown,
    private readonly bridge: HostedLatestFrameBridge
  ) {
    this.#binding = {
      operator: { ...binding.operator },
      worker: { ...binding.worker }
    };
  }

  async accept(value: unknown): Promise<void> {
    if (!value || typeof value !== "object" || Array.isArray(value)) {
      throw new HostedWorkerFrameError("HOSTED_WORKER_FRAME_INVALID", "Invalid hosted worker frame");
    }
    const envelope = value as Partial<HostedWorkerFrameEnvelope> & Record<string, unknown>;
    const keys = Object.keys(envelope);
    if (keys.length !== 6
      || !keys.every((key) => [
        "version", "type", "interventionId", "epoch", "workerGeneration", "frame"
      ].includes(key))
      || envelope.version !== HOSTED_WORKER_DATA_PROTOCOL_VERSION
      || envelope.type !== "frame"
      || typeof envelope.interventionId !== "string"
      || !Number.isSafeInteger(envelope.epoch)
      || !Number.isSafeInteger(envelope.workerGeneration)) {
      throw new HostedWorkerFrameError("HOSTED_WORKER_FRAME_INVALID", "Invalid hosted worker frame");
    }

    assertHostedOperatorBindingCurrent(this.#binding, this.currentOperator(), this.registry);
    if (envelope.interventionId !== this.#binding.worker.interventionId
      || envelope.epoch !== this.#binding.worker.epoch
      || envelope.workerGeneration !== this.#binding.worker.workerGeneration) {
      throw new HostedWorkerFrameError(
        "HOSTED_WORKER_FRAME_STALE_ROUTE",
        "Hosted worker frame route is stale"
      );
    }
    const frame = parseHostedEphemeralFrame(envelope.frame);
    await this.bridge.publish(frame);
  }
}

export class HostedWorkerRouteGate {
  #workerGeneration: number | undefined;
  #closed = false;
  #uncertain = false;
  #inFlight: Promise<void> | undefined;
  readonly #maxRouteHistory: number;
  readonly #routes = new Map<string, WorkerRouteState>();

  constructor(maxRouteHistory = 4096) {
    if (!Number.isSafeInteger(maxRouteHistory) || maxRouteHistory < 1 || maxRouteHistory > 65536) {
      throw new HostedHumanInputError("HOSTED_INPUT_INVALID", "Invalid worker route capacity");
    }
    this.#maxRouteHistory = maxRouteHistory;
  }

  capacity() { return { routeHistory: this.#routes.size, maxRouteHistory: this.#maxRouteHistory }; }

  /** Legacy synchronous path: fences immediately but cannot confirm an asynchronous mutation drain. */
  applyControl(message: Readonly<HostedWorkerControlMessage>): void {
    this.#applyControl(message);
    if (message.type === "revoke" && this.#inFlight) {
      throw new HostedHumanInputError("HOSTED_INPUT_BUSY", "Worker mutation drain requires acknowledgement");
    }
  }

  /** Remote control ACK must await this method, not just delivery or admission fencing. */
  async applyControlAndDrain(message: Readonly<HostedWorkerControlMessage>): Promise<void> {
    this.#applyControl(message);
    if (message.type === "revoke") {
      await this.#inFlight;
      this.#assertCertain();
    }
  }

  /** Fence the entire old channel before a replacement gate can be admitted. */
  async closeAndDrain(): Promise<void> {
    this.#closed = true;
    for (const route of this.#routes.values()) route.active = false;
    await this.#inFlight;
    this.#assertCertain();
  }

  #assertCertain(): void {
    if (this.#uncertain) throw new HostedHumanInputError("HOSTED_INPUT_TRANSPORT_FAILURE", "Worker mutation outcome is uncertain");
  }

  #assertOpen(): void {
    if (this.#closed) throw new HostedHumanInputError("HOSTED_INPUT_CLOSED", "Worker channel is closed");
    this.#assertCertain();
  }

  #applyControl(message: Readonly<HostedWorkerControlMessage>): void {
    this.#assertOpen();
    if (!message || typeof message !== "object" || message.version !== 1) {
      throw new HostedHumanInputError("HOSTED_INPUT_STALE_ROUTE", "Hosted worker control version is stale");
    }
    if (message.type === "registered") {
      if (!exactKeys(message, ["version", "type", "workerGeneration"]) || !Number.isSafeInteger(message.workerGeneration) || message.workerGeneration <= 0) {
        throw new HostedHumanInputError("HOSTED_INPUT_STALE_ROUTE", "Hosted worker generation is invalid");
      }
      if (this.#workerGeneration !== undefined && this.#workerGeneration !== message.workerGeneration) {
        throw new HostedHumanInputError("HOSTED_INPUT_STALE_ROUTE", "Hosted worker generation changed on one channel");
      }
      this.#workerGeneration = message.workerGeneration;
      return;
    }

    if (this.#workerGeneration === undefined || message.workerGeneration !== this.#workerGeneration) {
      throw new HostedHumanInputError("HOSTED_INPUT_STALE_ROUTE", "Hosted worker control generation is stale");
    }

    if ((message.type !== "bind" && message.type !== "revoke")
      || !exactKeys(message, ["version", "type", "interventionId", "epoch", "workerGeneration"])
      || typeof message.interventionId !== "string" || message.interventionId.length < 1 || message.interventionId.length > 160
      || /[\0\r\n]/.test(message.interventionId) || !Number.isSafeInteger(message.epoch) || message.epoch < 0) {
      throw new HostedHumanInputError("HOSTED_INPUT_INVALID", "Invalid hosted worker control message");
    }
    const existing = this.#routes.get(message.interventionId);
    if (message.type === "bind") {
      if (this.#inFlight && (!existing || !existing.active)) {
        throw new HostedHumanInputError("HOSTED_INPUT_BUSY", "Worker mutation is still in flight");
      }
      if (!existing && this.#routes.size >= this.#maxRouteHistory) {
        throw new HostedHumanInputError("HOSTED_INPUT_BUSY", "Worker route history capacity exhausted");
      }
      if (existing && (existing.epoch > message.epoch
        || (!existing.active && existing.epoch === message.epoch)
        || (existing.active && existing.epoch !== message.epoch))) {
        throw new HostedHumanInputError("HOSTED_INPUT_STALE_ROUTE", "Hosted worker route epoch is stale");
      }
      this.#routes.set(message.interventionId, {
        active: true,
        interventionId: message.interventionId,
        epoch: message.epoch,
        workerGeneration: message.workerGeneration
      });
      return;
    }

    if (!existing || !existing.active
      || existing.epoch !== message.epoch
      || existing.workerGeneration !== message.workerGeneration) {
      throw new HostedHumanInputError("HOSTED_INPUT_STALE_ROUTE", "Hosted worker revoke route is stale");
    }
    existing.active = false;
  }

  frameEnvelope(
    interventionId: string,
    epoch: number,
    frameValue: unknown
  ): HostedWorkerFrameEnvelope {
    if (this.#closed || this.#uncertain || this.#workerGeneration === undefined) {
      throw new HostedWorkerFrameError(
        "HOSTED_WORKER_FRAME_STALE_ROUTE",
        "Hosted worker frame generation is unavailable"
      );
    }
    const route = this.#routes.get(interventionId);
    if (!route || !route.active
      || route.epoch !== epoch
      || route.workerGeneration !== this.#workerGeneration) {
      throw new HostedWorkerFrameError(
        "HOSTED_WORKER_FRAME_STALE_ROUTE",
        "Hosted worker frame route is stale"
      );
    }
    return {
      version: HOSTED_WORKER_DATA_PROTOCOL_VERSION,
      type: "frame",
      interventionId,
      epoch,
      workerGeneration: this.#workerGeneration,
      frame: parseHostedEphemeralFrame(frameValue)
    };
  }

  async applyHumanInput(
    envelope: Readonly<HostedWorkerInputEnvelope>,
    onInput: (input: HostedHumanInput) => void | Promise<void>
  ): Promise<void> {
    this.#assertOpen();
    if (this.#inFlight) throw new HostedHumanInputError("HOSTED_INPUT_BUSY", "Worker mutation is already in flight");
    if (!envelope || typeof envelope !== "object" || !exactKeys(envelope, ["version", "type", "interventionId", "epoch", "workerGeneration", "input"])
      || envelope.version !== HOSTED_WORKER_DATA_PROTOCOL_VERSION
      || envelope.type !== "human_input"
      || this.#workerGeneration === undefined
      || envelope.workerGeneration !== this.#workerGeneration) {
      throw new HostedHumanInputError("HOSTED_INPUT_STALE_ROUTE", "Hosted Human input generation is stale");
    }
    const route = this.#routes.get(envelope.interventionId);
    if (!route || !route.active
      || route.epoch !== envelope.epoch
      || route.workerGeneration !== envelope.workerGeneration) {
      throw new HostedHumanInputError("HOSTED_INPUT_STALE_ROUTE", "Hosted Human input route is stale");
    }
    const input = parseHostedHumanInput(envelope.input);
    // Install the drain promise before invoking consumer code, including reentrant callbacks.
    let finish!: () => void;
    this.#inFlight = new Promise<void>(resolve => { finish = resolve; });
    try {
      await onInput(input);
    } catch (error) {
      // Rejected mutation may be indeterminate; a later revoke must not certify quiescence.
      this.#uncertain = true;
      for (const current of this.#routes.values()) current.active = false;
      throw error;
    } finally {
      this.#inFlight = undefined;
      finish();
    }
  }
}
