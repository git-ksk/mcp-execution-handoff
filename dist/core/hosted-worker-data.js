import { assertHostedOperatorBindingCurrent } from "./hosted-operator-binding.js";
import { parseHostedEphemeralFrame } from "./hosted-latest-frame-bridge.js";
export const HOSTED_WORKER_DATA_PROTOCOL_VERSION = 1;
export class HostedWorkerFrameError extends Error {
    code;
    constructor(code, message) {
        super(message);
        this.code = code;
        this.name = "HostedWorkerFrameError";
    }
}
export class HostedHumanInputError extends Error {
    code;
    constructor(code, message) {
        super(message);
        this.code = code;
        this.name = "HostedHumanInputError";
    }
}
const MAX_TEXT_BYTES = 4 * 1024;
const MAX_KEY_BYTES = 64;
const MAX_SCROLL_DELTA = 2_000;
function utf8Bytes(value) {
    return new TextEncoder().encode(value).byteLength;
}
function exactKeys(value, allowed) {
    const keys = Object.keys(value);
    return keys.length === allowed.length && keys.every((key) => allowed.includes(key));
}
export function parseHostedHumanInput(value) {
    if (!value || typeof value !== "object" || Array.isArray(value)) {
        throw new HostedHumanInputError("HOSTED_INPUT_INVALID", "Invalid hosted Human input");
    }
    const record = value;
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
            return { kind: "scroll", deltaY: record.deltaY };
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
    registry;
    currentOperator;
    peer;
    #binding;
    #busy = false;
    #closed = false;
    constructor(binding, registry, currentOperator, peer) {
        this.registry = registry;
        this.currentOperator = currentOperator;
        this.peer = peer;
        this.#binding = {
            operator: { ...binding.operator },
            worker: { ...binding.worker }
        };
    }
    async dispatch(value) {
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
        }
        catch (error) {
            if (error instanceof HostedHumanInputError && error.code === "HOSTED_INPUT_STALE_ROUTE") {
                throw error;
            }
            this.#closed = true;
            throw new HostedHumanInputError("HOSTED_INPUT_TRANSPORT_FAILURE", "Hosted Human input transport failed");
        }
        finally {
            this.#busy = false;
        }
    }
    close() {
        this.#closed = true;
    }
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
    registry;
    currentOperator;
    bridge;
    #binding;
    constructor(binding, registry, currentOperator, bridge) {
        this.registry = registry;
        this.currentOperator = currentOperator;
        this.bridge = bridge;
        this.#binding = {
            operator: { ...binding.operator },
            worker: { ...binding.worker }
        };
    }
    async accept(value) {
        if (!value || typeof value !== "object" || Array.isArray(value)) {
            throw new HostedWorkerFrameError("HOSTED_WORKER_FRAME_INVALID", "Invalid hosted worker frame");
        }
        const envelope = value;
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
            throw new HostedWorkerFrameError("HOSTED_WORKER_FRAME_STALE_ROUTE", "Hosted worker frame route is stale");
        }
        const frame = parseHostedEphemeralFrame(envelope.frame);
        await this.bridge.publish(frame);
    }
}
export class HostedWorkerRouteGate {
    #workerGeneration;
    #closed = false;
    #uncertain = false;
    #inFlight;
    #maxRouteHistory;
    #routes = new Map();
    constructor(maxRouteHistory = 4096) {
        if (!Number.isSafeInteger(maxRouteHistory) || maxRouteHistory < 1 || maxRouteHistory > 65536) {
            throw new HostedHumanInputError("HOSTED_INPUT_INVALID", "Invalid worker route capacity");
        }
        this.#maxRouteHistory = maxRouteHistory;
    }
    capacity() { return { routeHistory: this.#routes.size, maxRouteHistory: this.#maxRouteHistory }; }
    /** Legacy synchronous path: fences immediately but cannot confirm an asynchronous mutation drain. */
    applyControl(message) {
        this.#applyControl(message);
        if (message.type === "revoke" && this.#inFlight) {
            throw new HostedHumanInputError("HOSTED_INPUT_BUSY", "Worker mutation drain requires acknowledgement");
        }
    }
    /** Remote control ACK must await this method, not just delivery or admission fencing. */
    async applyControlAndDrain(message) {
        this.#applyControl(message);
        if (message.type === "revoke") {
            await this.#inFlight;
            this.#assertCertain();
        }
    }
    /** Fence the entire old channel before a replacement gate can be admitted. */
    async closeAndDrain() {
        this.#closed = true;
        for (const route of this.#routes.values())
            route.active = false;
        await this.#inFlight;
        this.#assertCertain();
    }
    #assertCertain() {
        if (this.#uncertain)
            throw new HostedHumanInputError("HOSTED_INPUT_TRANSPORT_FAILURE", "Worker mutation outcome is uncertain");
    }
    #assertOpen() {
        if (this.#closed)
            throw new HostedHumanInputError("HOSTED_INPUT_CLOSED", "Worker channel is closed");
        this.#assertCertain();
    }
    #applyControl(message) {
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
    frameEnvelope(interventionId, epoch, frameValue) {
        if (this.#closed || this.#uncertain || this.#workerGeneration === undefined) {
            throw new HostedWorkerFrameError("HOSTED_WORKER_FRAME_STALE_ROUTE", "Hosted worker frame generation is unavailable");
        }
        const route = this.#routes.get(interventionId);
        if (!route || !route.active
            || route.epoch !== epoch
            || route.workerGeneration !== this.#workerGeneration) {
            throw new HostedWorkerFrameError("HOSTED_WORKER_FRAME_STALE_ROUTE", "Hosted worker frame route is stale");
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
    async applyHumanInput(envelope, onInput) {
        this.#assertOpen();
        if (this.#inFlight)
            throw new HostedHumanInputError("HOSTED_INPUT_BUSY", "Worker mutation is already in flight");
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
        let finish;
        this.#inFlight = new Promise(resolve => { finish = resolve; });
        try {
            await onInput(input);
        }
        catch (error) {
            // Rejected mutation may be indeterminate; a later revoke must not certify quiescence.
            this.#uncertain = true;
            for (const current of this.#routes.values())
                current.active = false;
            throw error;
        }
        finally {
            this.#inFlight = undefined;
            finish();
        }
    }
}
//# sourceMappingURL=hosted-worker-data.js.map