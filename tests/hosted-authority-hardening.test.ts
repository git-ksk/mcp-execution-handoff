import assert from "node:assert/strict";
import test from "node:test";
import {
  ExecutionHandoffState, HostedWorkerRegistry, HostedWorkerRouteGate,
  HostedWorkerControlChannel, HostedInterventionRouteLifecycle,
  HostedLatestFrameBridge, bindHostedOperatorSession
} from "../src/core/index.js";

const principal = "a".repeat(64);
const auth = { workerId: "worker", principalBinding: principal, channelBinding: "b".repeat(64) };
const request = { interventionId: "i", epoch: 1, principalBinding: principal };
const control = { version: 1 as const, interventionId: "i", epoch: 1, workerGeneration: 1 };
const operator = () => ({ sessionId: "operator", ...request, expiresAt: Date.now()+60_000, viewerGeneration: 1 });
function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>(r => { resolve = r; });
  return { promise, resolve };
}

test("terminally revoked route cannot be resurrected even across worker reconnect", () => {
  const registry = new HostedWorkerRegistry();
  const w = registry.register(auth);
  const lease = registry.bindIntervention({ ...request, workerId: w.workerId, workerGeneration: w.generation });
  registry.releaseIntervention(lease);
  assert.throws(() => registry.bindIntervention(lease));
  assert.throws(() => registry.assertCurrent(lease));
  registry.disconnect(w.workerId, w.generation, auth.channelBinding);
  const next = registry.register({...auth, channelBinding: "c".repeat(64)});
  assert.throws(() => registry.bindIntervention({...lease, workerGeneration: next.generation}));
  const fresh = registry.bindIntervention({...lease, epoch: 2, workerGeneration: next.generation});
  registry.assertCurrent(fresh);
  assert.throws(() => registry.assertCurrent(lease));
});

test("worker gate retains revoked epoch fence", async () => {
  const gate = new HostedWorkerRouteGate();
  gate.applyControl({version: 1, type: "registered", workerGeneration: 1});
  gate.applyControl({...control, type: "bind"});
  gate.applyControl({...control, type: "revoke"});
  assert.throws(() => gate.applyControl({...control, type: "bind"}));
  await assert.rejects(gate.applyHumanInput({...control, type: "human_input", input: {kind:"tap",x:0.5,y:0.5}}, () => assert.fail("stale mutation")));
  gate.applyControl({...control, epoch: 2, type: "bind"});
  assert.throws(() => gate.applyControl({...control, type: "bind"}));
});

test("terminal cancellation blocks bind including higher epochs until transition commits", async () => {
  const registry = new HostedWorkerRegistry();
  const blocked = deferred(), entered = deferred();
  const channel = await HostedWorkerControlChannel.open(registry, auth, {async send(m) {
    if(m.type === "revoke") { entered.resolve(); await blocked.promise; }
  }});
  const state = new ExecutionHandoffState(Date.now, () => "i");
  state.begin({reason:"test", resumePolicy:"never_replay"});
  state.claimHuman("i");
  const route = await channel.bindIntervention(request);
  const life = new HostedInterventionRouteLifecycle(state, channel, bindHostedOperatorSession(operator(),route,registry));
  const pending = life.cancelHuman();
  await entered.promise;
  try {
    await assert.rejects(channel.bindIntervention(request));
    await assert.rejects(channel.bindIntervention({...request, epoch: 2}));
    assert.equal(state.getAuthority(), "human");
  } finally { blocked.resolve(); await pending; }
  assert.equal(state.getAuthority(), "agent");
  assert.throws(() => registry.assertCurrent(route));
});

test("duplicate authenticated channel open cannot fence the original owner", async () => {
  const registry = new HostedWorkerRegistry();
  const blocked = deferred();
  const pending = HostedWorkerControlChannel.open(registry, auth, {send: () => blocked.promise});
  try {
    await assert.rejects(HostedWorkerControlChannel.open(registry,auth,{send(){throw Error("duplicate sent");}}));
    assert.equal(registry.get(auth.workerId)?.generation,1);
  } finally { blocked.resolve(); }
  const channel = await pending;
  const route = await channel.bindIntervention(request);
  channel.assertCurrent(route);
});

test("new publish supersedes pending frame when backpressure clears without drain", async () => {
  const registry = new HostedWorkerRegistry();
  const w = registry.register(auth);
  const route = registry.bindIntervention({...request,workerId:w.workerId,workerGeneration:w.generation});
  const op = operator(), sent: number[] = [];
  let buffered = 100;
  const bridge = new HostedLatestFrameBridge({binding:bindHostedOperatorSession(op,route,registry),registry,currentOperator:()=>op,maxBufferedBytes:10,peer:{bufferedAmount:()=>buffered,sendFrame:f=>{sent.push(f.data[0]!);}}});
  const frame = (n:number) => ({data:Uint8Array.of(n),width:1,height:1,mimeType:"image/jpeg" as const});
  await bridge.publish(frame(1));
  buffered=0;
  await bridge.publish(frame(2));
  assert.deepEqual(sent,[2]);
  assert.equal(bridge.diagnostics().pending,false);
  assert.equal(bridge.diagnostics().droppedFrames,1);
});
