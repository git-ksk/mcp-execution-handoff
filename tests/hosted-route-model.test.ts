import assert from "node:assert/strict";
import test from "node:test";
import { HostedWorkerRegistry, HostedWorkerRouteGate } from "../src/core/index.js";

const principal = "a".repeat(64);
const auth = {workerId:"worker",principalBinding:principal,channelBinding:"b".repeat(64)};

// Independent, finite route model: a retired epoch cannot return; transport loss is
// recoverable only through a new authenticated generation. Each seed is reproducible.
for (const seed of [1,42,1729,0xdecafbad]) {
  test("hosted route model seed="+seed, async () => {
    let rng=seed>>>0;
    const next=()=>{rng=(Math.imul(rng,1664525)+1013904223)>>>0;return rng;};
    const registry=new HostedWorkerRegistry(Date.now,{maxRouteHistory:4});
    let registration=registry.register(auth);
    let gate=new HostedWorkerRouteGate(4);
    gate.applyControl({version:1,type:"registered",workerGeneration:registration.generation});
    let epoch=0, phase:"new"|"active"|"lost"|"retired"="new";
    let live:ReturnType<typeof registry.bindIntervention>|undefined;
    const history:NonNullable<typeof live>[]=[];
    const trace:string[]=[];
    for(let step=0;step<250;step++) {
      const action=(next()>>>16)%5;
      const e= Math.max(0,epoch+((next()>>>16)%3)-1);
      const request={interventionId:"route",epoch:e,principalBinding:principal,workerId:auth.workerId,workerGeneration:registration.generation};
      const message={version:1 as const,interventionId:request.interventionId,epoch:e,workerGeneration:registration.generation};
      trace.push(action+":"+e+":"+phase);
      try {
        if(action===0) {
          const allowed=phase==="new" || (phase==="active"?e===epoch:phase==="retired"?e>epoch:e>=epoch);
          if(allowed) {
            live=registry.bindIntervention(request);
            gate.applyControl({...message,type:"bind"});
            epoch=e;phase="active";history.push(live);
          } else assert.throws(()=>registry.bindIntervention(request));
        } else if(action===1 && phase==="active" && live) {
          registry.releaseIntervention(live);
          gate.applyControl({...message,epoch,type:"revoke"});
          phase="retired";live=undefined;
        } else if(action===2) {
          await gate.closeAndDrain();
          registry.disconnect(auth.workerId,registration.generation,auth.channelBinding);
          if(phase==="active")phase="lost";
          live=undefined;
          registration=registry.register(auth);
          gate=new HostedWorkerRouteGate(4);
          gate.applyControl({version:1,type:"registered",workerGeneration:registration.generation});
        } else if(action===3) {
          const permitted=phase==="active"&&e===epoch;
          const input=gate.applyHumanInput({...message,type:"human_input",input:{kind:"key",key:"Enter"}},()=>{assert.equal(permitted,true);});
          if(permitted)await input;else await assert.rejects(input);
        }
        if(live) registry.assertCurrent(live);
        for(const old of history) {
          if(live && old.epoch===live.epoch && old.workerGeneration===live.workerGeneration)continue;
          assert.throws(()=>registry.assertCurrent(old));
        }
        assert.ok(registry.capacity().routeHistory<=4);
        assert.ok(gate.capacity().routeHistory<=4);
      } catch(error) {
        throw new Error("seed="+seed+" step="+step+" trace="+trace.slice(-20).join(","),{cause:error});
      }
    }
  });
}
