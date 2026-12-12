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

test("synchronous revoke cannot report success while a mutation is in flight", async () => {
  const gate = new HostedWorkerRouteGate();
  gate.applyControl({version:1,type:"registered",workerGeneration:1});
  gate.applyControl({...control,type:"bind"});
  const blocked=deferred();
  const pending=gate.applyHumanInput({...control,type:"human_input",input:{kind:"tap",x:0.5,y:0.5}},()=>blocked.promise);
  try {
    assert.throws(()=>gate.applyControl({...control,type:"revoke"}));
    await assert.rejects(gate.applyHumanInput({...control,type:"human_input",input:{kind:"tap",x:0.5,y:0.5}},()=>assert.fail("admitted after fence")));
  } finally {blocked.resolve();await pending;}
});

test("worker history and registry identity history fail closed at capacity without eviction", async () => {
  const registry = new HostedWorkerRegistry(Date.now, {maxWorkerIdentities:2,maxRouteHistory:8});
  const gate = new HostedWorkerRouteGate(8);
  const w=registry.register(auth);
  gate.applyControl({version:1,type:"registered",workerGeneration:1});
  for(let i=0;i<8;i++) {
    const interventionId="route-"+i;
    const lease=registry.bindIntervention({...request,interventionId,workerId:w.workerId,workerGeneration:w.generation});
    const message={...control,interventionId};
    gate.applyControl({...message,type:"bind"});
    registry.releaseIntervention(lease);
    gate.applyControl({...message,type:"revoke"});
    assert.throws(()=>registry.bindIntervention(lease));
    assert.throws(()=>gate.applyControl({...message,type:"bind"}));
  }
  assert.throws(()=>registry.bindIntervention({...request,workerId:w.workerId,workerGeneration:1}),/capacity/);
  assert.throws(()=>gate.applyControl({...control,type:"bind"}),/capacity/);
  assert.deepEqual(registry.capacity(),{workerIdentities:1,routeHistory:8,maxWorkerIdentities:2,maxRouteHistory:8});
  assert.deepEqual(gate.capacity(),{routeHistory:8,maxRouteHistory:8});
  registry.disconnect(w.workerId,w.generation,auth.channelBinding);
  const next=registry.register(auth);
  assert.equal(next.generation,2);
  const second=registry.register({...auth,workerId:"worker2"});
  registry.disconnect(second.workerId,second.generation,auth.channelBinding);
  assert.throws(()=>registry.register({...auth,workerId:"worker3"}),/capacity/);
  assert.throws(()=>registry.register({...auth,principalBinding:"z".repeat(64)}));
});

for (const terminal of ["done","cancel","expiry"] as const) {
  for (const outcome of ["drain","input-failure","lost-ack","disconnect"] as const) {
    test("hosted invariant interleaving: "+terminal+" / "+outcome, async () => {
      let now=1000;
      const registry=new HostedWorkerRegistry(()=>now);
      const gate=new HostedWorkerRouteGate();
      const blocked=deferred(), entered=deferred();
      const channel=await HostedWorkerControlChannel.open(registry,auth,{async send(m) {
        if(m.type==="revoke") entered.resolve();
        await gate.applyControlAndDrain(m);
        if(m.type==="revoke" && outcome==="lost-ack") throw Error("lost acknowledgement");
      }});
      const state=new ExecutionHandoffState(()=>now,()=>request.interventionId);
      state.begin({reason:"test",resumePolicy:"never_replay"});
      state.claimHuman(request.interventionId);
      const route=await channel.bindIntervention(request);
      const binding=bindHostedOperatorSession({...operator(),expiresAt:2000},route,registry,now);
      const lifecycle=new HostedInterventionRouteLifecycle(state,channel,binding,()=>now);
      const envelope={...control,type:"human_input" as const,input:{kind:"tap" as const,x:0.5,y:0.5}};
      let mutated=false;
      const input=gate.applyHumanInput(envelope,async()=>{
        await blocked.promise;
        if(outcome==="input-failure") throw Error("indeterminate mutation");
        assert.notEqual(state.getAuthority(),"agent");
        mutated=true;
      });
      const inputSettled=input.then(()=>true,()=>false);
      now=2000;
      const ending=terminal==="done"?lifecycle.markHumanDone():terminal==="cancel"?lifecycle.cancelHuman():lifecycle.expireOperatorSession();
      const ended=ending.then(()=>true,()=>false);
      await entered.promise;
      assert.equal(state.getAuthority(),"human");
      assert.throws(()=>registry.assertCurrent(route));
      await assert.rejects(channel.bindIntervention(request));
      await assert.rejects(channel.bindIntervention({...request,epoch:2}));
      await assert.rejects(gate.applyHumanInput(envelope,()=>assert.fail("input replay")));
      await assert.rejects(lifecycle.cancelHuman());
      if(outcome==="disconnect") await channel.disconnect();
      blocked.resolve();
      assert.equal(await inputSettled,outcome!=="input-failure");
      assert.equal(await ended,outcome==="drain");
      assert.equal(mutated,outcome!=="input-failure");
      assert.throws(()=>registry.assertCurrent(route));
      if(outcome==="drain") {
        assert.equal(state.getAuthority(),terminal==="cancel"?"agent":"none");
        if(terminal!=="cancel"){
          assert.throws(()=>state.resumeAgent(request.interventionId));
          state.markVerified(request.interventionId);
          state.resumeAgent(request.interventionId);
        }
      } else assert.equal(state.getAuthority(),"human");
    });
  }
}

test("closing old worker gate fences new input and waits for in-flight operation", async ()=>{
  const gate=new HostedWorkerRouteGate();
  gate.applyControl({version:1,type:"registered",workerGeneration:1});
  gate.applyControl({...control,type:"bind"});
  const blocked=deferred();
  const input=gate.applyHumanInput({...control,type:"human_input",input:{kind:"tap",x:0.5,y:0.5}},()=>blocked.promise);
  let drained=false;
  const close=gate.closeAndDrain().then(()=>{drained=true;});
  await Promise.resolve();
  assert.equal(drained,false);
  assert.throws(()=>gate.applyControl({...control,type:"bind"}));
  await assert.rejects(gate.applyHumanInput({...control,type:"human_input",input:{kind:"tap",x:0.5,y:0.5}},()=>assert.fail()));
  blocked.resolve();await input;await close;
  assert.equal(drained,true);
});
