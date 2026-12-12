export type HostedWorkerRegistryErrorCode =
  | "HOSTED_WORKER_CAPACITY_EXHAUSTED"
  | "HOSTED_WORKER_INVALID"
  | "HOSTED_WORKER_IDENTITY_CONFLICT"
  | "HOSTED_WORKER_ALREADY_CONNECTED"
  | "HOSTED_WORKER_NOT_CONNECTED"
  | "HOSTED_WORKER_STALE_GENERATION"
  | "HOSTED_WORKER_PRINCIPAL_MISMATCH"
  | "HOSTED_WORKER_ROUTE_CONFLICT"
  | "HOSTED_WORKER_ROUTE_NOT_FOUND";

export class HostedWorkerRegistryError extends Error {
  constructor(public readonly code: HostedWorkerRegistryErrorCode, message: string) {
    super(message);
    this.name = "HostedWorkerRegistryError";
  }
}

/**
 * An authenticated channel binding is an opaque digest/reference supplied by the deployment
 * transport after worker authentication. It is not a bearer credential and is never returned by
 * the registry or admitted to durable route metadata.
 */
export interface HostedWorkerRegistrationRequest {
  workerId: string;
  principalBinding: string;
  channelBinding: string;
}

export interface HostedWorkerRegistration {
  workerId: string;
  principalBinding: string;
  generation: number;
  registeredAt: number;
}

export interface HostedWorkerRouteRequest {
  interventionId: string;
  epoch: number;
  principalBinding: string;
  workerId: string;
  workerGeneration: number;
}

export interface HostedWorkerRouteLease {
  interventionId: string;
  epoch: number;
  principalBinding: string;
  workerId: string;
  workerGeneration: number;
}

interface ActiveWorker {
  registration: HostedWorkerRegistration;
  channelBinding: string;
}

interface RouteHistory {
  interventionId: string;
  epoch: number;
  principalBinding: string;
  workerId: string;
  workerGeneration: number;
  active: boolean;
  terminal: boolean;
  revoking: boolean;
}

export interface HostedWorkerRegistryLimits {
  maxWorkerIdentities?: number;
  maxRouteHistory?: number;
}

function boundedCapacity(value: number | undefined, fallback: number, max: number): number {
  const result = value ?? fallback;
  if (!Number.isSafeInteger(result) || result < 1 || result > max) {
    throw new HostedWorkerRegistryError("HOSTED_WORKER_INVALID", "Invalid hosted registry capacity");
  }
  return result;
}

const REGISTRATION_KEYS = new Set(["workerId", "principalBinding", "channelBinding"]);
const ROUTE_KEYS = new Set(["interventionId", "epoch", "principalBinding", "workerId", "workerGeneration"]);

function boundedString(value: unknown, min: number, max: number): value is string {
  return typeof value === "string"
    && value.length >= min
    && value.length <= max
    && !/[\0\r\n]/.test(value);
}

function exactKeys(value: object, allowed: ReadonlySet<string>): boolean {
  return Object.keys(value).every((key) => allowed.has(key));
}

function parseRegistrationRequest(value: HostedWorkerRegistrationRequest): HostedWorkerRegistrationRequest {
  if (!value || typeof value !== "object" || Array.isArray(value) || !exactKeys(value, REGISTRATION_KEYS)
    || !boundedString(value.workerId, 1, 160)
    || !boundedString(value.principalBinding, 16, 160)
    || !boundedString(value.channelBinding, 16, 160)) {
    throw new HostedWorkerRegistryError("HOSTED_WORKER_INVALID", "Invalid hosted worker registration");
  }
  return { workerId: value.workerId, principalBinding: value.principalBinding, channelBinding: value.channelBinding };
}

function parseRouteRequest(value: HostedWorkerRouteRequest): HostedWorkerRouteRequest {
  if (!value || typeof value !== "object" || Array.isArray(value) || !exactKeys(value, ROUTE_KEYS)
    || !boundedString(value.interventionId, 1, 160)
    || !Number.isSafeInteger(value.epoch) || value.epoch < 0
    || !boundedString(value.principalBinding, 16, 160)
    || !boundedString(value.workerId, 1, 160)
    || !Number.isSafeInteger(value.workerGeneration) || value.workerGeneration <= 0) {
    throw new HostedWorkerRegistryError("HOSTED_WORKER_INVALID", "Invalid hosted worker route");
  }
  return { ...value };
}

/**
 * Process-local reference registry for the hosted control-plane / execution-worker boundary.
 *
 * Authentication itself belongs to the deployment transport. The registry accepts only the
 * resulting opaque channel binding and then owns worker generation fencing and intervention
 * routing. No frame, Human input, credential, cookie, browser/application content, target identity,
 * or bearer token is part of this contract.
 *
 * A worker identity is principal-bound for the registry lifetime. Reconnect is allowed only after
 * the current channel is disconnected and increments the worker generation. An intervention may
 * reconnect at the same epoch only to the same worker identity; moving it to another worker
 * requires a fresh intervention. Terminal release fences the retired epoch across worker reconnects.
 */
export class HostedWorkerRegistry {
  private readonly activeWorkers = new Map<string, ActiveWorker>();
  private readonly workerPrincipals = new Map<string, string>();
  private readonly workerGenerations = new Map<string, number>();
  private readonly routes = new Map<string, RouteHistory>();

  private readonly maxWorkerIdentities: number;
  private readonly maxRouteHistory: number;

  constructor(private readonly now: () => number = Date.now, limits: HostedWorkerRegistryLimits = {}) {
    this.maxWorkerIdentities = boundedCapacity(limits.maxWorkerIdentities, 256, 4096);
    this.maxRouteHistory = boundedCapacity(limits.maxRouteHistory, 4096, 65536);
  }

  /** Counts only; no identities or content. History is deliberately not evicted. */
  capacity() {
    return { workerIdentities: this.workerPrincipals.size, routeHistory: this.routes.size,
      maxWorkerIdentities: this.maxWorkerIdentities, maxRouteHistory: this.maxRouteHistory };
  }

  register(request: HostedWorkerRegistrationRequest): HostedWorkerRegistration {
    const parsed = parseRegistrationRequest(request);
    const pinnedPrincipal = this.workerPrincipals.get(parsed.workerId);
    if (pinnedPrincipal !== undefined && pinnedPrincipal !== parsed.principalBinding) {
      throw new HostedWorkerRegistryError(
        "HOSTED_WORKER_IDENTITY_CONFLICT",
        "Hosted worker identity is already bound to another principal"
      );
    }

    const active = this.activeWorkers.get(parsed.workerId);
    if (active) {
      if (active.registration.principalBinding === parsed.principalBinding
        && active.channelBinding === parsed.channelBinding) {
        return { ...active.registration };
      }
      throw new HostedWorkerRegistryError(
        "HOSTED_WORKER_ALREADY_CONNECTED",
        "Hosted worker already has an active authenticated channel"
      );
    }

    if (pinnedPrincipal === undefined && this.workerPrincipals.size >= this.maxWorkerIdentities) {
      throw new HostedWorkerRegistryError("HOSTED_WORKER_CAPACITY_EXHAUSTED", "Hosted worker identity capacity exhausted");
    }
    const previousGeneration = this.workerGenerations.get(parsed.workerId) ?? 0;
    if (!Number.isSafeInteger(previousGeneration) || previousGeneration >= Number.MAX_SAFE_INTEGER) {
      throw new HostedWorkerRegistryError("HOSTED_WORKER_INVALID", "Hosted worker generation exhausted");
    }
    const generation = previousGeneration + 1;
    const registeredAt = this.now();
    if (!Number.isSafeInteger(registeredAt) || registeredAt < 0) {
      throw new HostedWorkerRegistryError("HOSTED_WORKER_INVALID", "Invalid hosted worker registration time");
    }

    const registration: HostedWorkerRegistration = {
      workerId: parsed.workerId,
      principalBinding: parsed.principalBinding,
      generation,
      registeredAt
    };
    this.workerPrincipals.set(parsed.workerId, parsed.principalBinding);
    this.workerGenerations.set(parsed.workerId, generation);
    this.activeWorkers.set(parsed.workerId, { registration, channelBinding: parsed.channelBinding });
    return { ...registration };
  }

  get(workerId: string): HostedWorkerRegistration | undefined {
    if (!boundedString(workerId, 1, 160)) return undefined;
    const active = this.activeWorkers.get(workerId);
    return active ? { ...active.registration } : undefined;
  }

  disconnect(workerId: string, generation: number, channelBinding: string): HostedWorkerRouteLease[] {
    const active = this.requireWorker(workerId);
    if (!Number.isSafeInteger(generation) || generation <= 0 || active.registration.generation !== generation) {
      throw new HostedWorkerRegistryError(
        "HOSTED_WORKER_STALE_GENERATION",
        "Hosted worker disconnect generation is stale"
      );
    }
    if (!boundedString(channelBinding, 16, 160) || active.channelBinding !== channelBinding) {
      throw new HostedWorkerRegistryError(
        "HOSTED_WORKER_STALE_GENERATION",
        "Hosted worker disconnect channel is stale"
      );
    }

    this.activeWorkers.delete(workerId);
    const revoked: HostedWorkerRouteLease[] = [];
    for (const route of this.routes.values()) {
      if (route.active && route.workerId === workerId && route.workerGeneration === generation) {
        route.active = false;
        revoked.push(this.publicRoute(route));
      }
    }
    return revoked;
  }

  bindIntervention(request: HostedWorkerRouteRequest): HostedWorkerRouteLease {
    const parsed = parseRouteRequest(request);
    const worker = this.requireWorker(parsed.workerId);
    if (worker.registration.generation !== parsed.workerGeneration) {
      throw new HostedWorkerRegistryError(
        "HOSTED_WORKER_STALE_GENERATION",
        "Hosted worker route generation is stale"
      );
    }
    if (worker.registration.principalBinding !== parsed.principalBinding) {
      throw new HostedWorkerRegistryError(
        "HOSTED_WORKER_PRINCIPAL_MISMATCH",
        "Hosted worker route principal does not match authenticated worker"
      );
    }

    const existing = this.routes.get(parsed.interventionId);
    if (existing) {
      if (existing.principalBinding !== parsed.principalBinding || existing.workerId !== parsed.workerId) {
        throw new HostedWorkerRegistryError(
          "HOSTED_WORKER_ROUTE_CONFLICT",
          "Hosted worker route cannot move to another principal or worker identity"
        );
      }
      if (existing.revoking || (existing.terminal && parsed.epoch <= existing.epoch)
        || (existing.active && parsed.epoch !== existing.epoch)) {
        throw new HostedWorkerRegistryError(
          "HOSTED_WORKER_ROUTE_CONFLICT",
          "Hosted worker route is active at another epoch or terminally fenced"
        );
      }
      if (existing.epoch > parsed.epoch) {
        throw new HostedWorkerRegistryError(
          "HOSTED_WORKER_ROUTE_CONFLICT",
          "Hosted worker route epoch is stale"
        );
      }
      if (existing.epoch === parsed.epoch && existing.active) {
        if (existing.workerGeneration !== parsed.workerGeneration) {
          throw new HostedWorkerRegistryError(
            "HOSTED_WORKER_ROUTE_CONFLICT",
            "Hosted worker route already has an active generation"
          );
        }
        return this.publicRoute(existing);
      }
      existing.epoch = parsed.epoch;
      existing.workerGeneration = parsed.workerGeneration;
      existing.active = true;
      existing.terminal = false;
      return this.publicRoute(existing);
    }

    if (this.routes.size >= this.maxRouteHistory) {
      throw new HostedWorkerRegistryError("HOSTED_WORKER_CAPACITY_EXHAUSTED", "Hosted route history capacity exhausted");
    }
    const route: RouteHistory = { ...parsed, active: true, terminal: false, revoking: false };
    this.routes.set(parsed.interventionId, route);
    return this.publicRoute(route);
  }

  assertCurrent(route: HostedWorkerRouteLease): void {
    const parsed = parseRouteRequest(route);
    const activeWorker = this.activeWorkers.get(parsed.workerId);
    const current = this.routes.get(parsed.interventionId);
    if (!activeWorker
      || activeWorker.registration.generation !== parsed.workerGeneration
      || activeWorker.registration.principalBinding !== parsed.principalBinding
      || !current
      || !current.active
      || current.epoch !== parsed.epoch
      || current.principalBinding !== parsed.principalBinding
      || current.workerId !== parsed.workerId
      || current.workerGeneration !== parsed.workerGeneration) {
      throw new HostedWorkerRegistryError(
        "HOSTED_WORKER_STALE_GENERATION",
        "Hosted worker route is no longer current"
      );
    }
  }

  releaseIntervention(route: HostedWorkerRouteLease): void {
    this.retireIntervention(route, false);
  }

  /** Fence admission until remote revocation and the synchronous lifecycle transition complete. */
  beginRevocation(route: HostedWorkerRouteLease): void {
    this.retireIntervention(route, true);
  }

  completeRevocation(route: HostedWorkerRouteLease): void {
    const current = this.routes.get(route.interventionId);
    if (!current || !current.revoking || current.epoch !== route.epoch
      || current.workerId !== route.workerId || current.workerGeneration !== route.workerGeneration
      || current.principalBinding !== route.principalBinding) {
      throw new HostedWorkerRegistryError("HOSTED_WORKER_STALE_GENERATION", "Hosted revocation is no longer current");
    }
    current.revoking = false;
  }

  private retireIntervention(route: HostedWorkerRouteLease, revoking: boolean): void {
    const parsed = parseRouteRequest(route);
    const current = this.routes.get(parsed.interventionId);
    if (!current || !current.active) {
      throw new HostedWorkerRegistryError("HOSTED_WORKER_ROUTE_NOT_FOUND", "Hosted worker route is not active");
    }
    if (current.epoch !== parsed.epoch
      || current.principalBinding !== parsed.principalBinding
      || current.workerId !== parsed.workerId
      || current.workerGeneration !== parsed.workerGeneration) {
      throw new HostedWorkerRegistryError(
        "HOSTED_WORKER_STALE_GENERATION",
        "Hosted worker route release is stale"
      );
    }
    current.active = false;
    current.terminal = true;
    current.revoking = revoking;
  }

  private requireWorker(workerId: string): ActiveWorker {
    if (!boundedString(workerId, 1, 160)) {
      throw new HostedWorkerRegistryError("HOSTED_WORKER_INVALID", "Invalid hosted worker identity");
    }
    const active = this.activeWorkers.get(workerId);
    if (!active) {
      throw new HostedWorkerRegistryError("HOSTED_WORKER_NOT_CONNECTED", "Hosted worker is not connected");
    }
    return active;
  }

  private publicRoute(route: RouteHistory): HostedWorkerRouteLease {
    return {
      interventionId: route.interventionId,
      epoch: route.epoch,
      principalBinding: route.principalBinding,
      workerId: route.workerId,
      workerGeneration: route.workerGeneration
    };
  }
}
