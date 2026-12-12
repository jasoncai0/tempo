export type TurnHint = {keys:string[]|null; priority:number};
type Work = {hint:TurnHint; run:()=>Promise<void>; resolve:()=>void; reject:(error:unknown)=>void};

/** A null scope needs the global conversation focus and cannot cross another turn. */
function independent(a:TurnHint,b:TurnHint) {
  return a.keys!==null && b.keys!==null && !a.keys.some(key=>b.keys!.includes(key));
}

export function createTurnQueue() {
  const waiting:Work[]=[];
  let active=false;
  async function drain() {
    while(waiting.length){
      let best=0;
      for(let i=1;i<waiting.length;i++){
        const hint=waiting[i].hint;
        if(hint.priority<waiting[best].hint.priority && waiting.slice(0,i).every(earlier=>independent(earlier.hint,hint)))best=i;
      }
      const [job]=waiting.splice(best,1);
      try{await job.run();job.resolve();}catch(error){job.reject(error);}
    }
    active=false;
  }
  return {
    add(hint:TurnHint,run:Work['run']):Promise<void>{
      return new Promise((resolve,reject)=>{
        waiting.push({hint,run,resolve,reject});
        if(!active){active=true;queueMicrotask(()=>void drain());}
      });
    }
  };
}
