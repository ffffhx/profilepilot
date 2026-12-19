import { readFileSync } from 'node:fs';
import { invalid } from './records';
import { splitLongFlag, takeBooleanFlag, takeLongFlag } from '../cli-flag-parser';

export const debugMethods = ['debug','network','route','console','errors','trace','profiler'];
/** Shared by the extension CLI and Gateway engine. JSON is useful for headers and categories. */
export function parseDebugArgs(method:string,input:string[],initial:Record<string,any>={}):Record<string,any>{
  const args=[...input];let p={...initial};
  const paramsInline=takeLongFlag(args,'--params',{onError:invalid,missingMessage:'--params requires a value',allowLeadingDash:true});
  const paramsFile=takeLongFlag(args,'--params-file',{onError:invalid,missingMessage:'--params-file requires a value'});
  const paramsStdin=takeBooleanFlag(args,'--params-stdin',invalid);
  const sources=[paramsInline!==undefined,paramsFile!==undefined,paramsStdin].filter(Boolean);
  if(sources.length>1)invalid('Use one params source');
  if(sources.length){
    const text=paramsInline!==undefined?paramsInline:readFileSync(paramsStdin?0:paramsFile!,'utf8');
    let parsed;try{parsed=JSON.parse(text.replace(/^\uFEFF/,''));}catch{invalid('Invalid params JSON');}
    if(!parsed||typeof parsed!=='object'||Array.isArray(parsed))invalid('params must be an object');
    p={...p,...parsed};
  }
  const strings:Record<string,string>={
    '--filter':'filter','--match':'match','--type':'type','--method':'method','--status':'status',
    '--level':'level','--body':'body','--content-type':'contentType','--content':'content',
    '--output':'path','--out':'path','--id':'id','--headers':'headers'
  };
  const numbers:Record<string,string>={'--limit':'limit','--since':'since','--offset':'offset','--text-limit':'textLimit','--delay':'delayMs'};
  const bools:Record<string,string>={
    '--clear':'clear','--failed':'failed','--abort':'abort','--details':'details',
    '--include-headers':'includeHeaders','--include-body':'includeBody','--full':'full','--capture-bodies':'captureBodies'
  };
  const positionals:string[]=[];
  while(args.length){
    const arg=args.shift()!;
    const parsed=splitLongFlag(arg);
    if(parsed){
      const key=parsed.flag;
      if(bools[key]){if(parsed.hasInlineValue)invalid(`${key} does not accept a value`);p[bools[key]]=true;}
      else if(key==='--no-body'){if(parsed.hasInlineValue)invalid('--no-body does not accept a value');p.body=false;}
      else if(strings[key]||numbers[key]){
        const value=parsed.hasInlineValue?parsed.inlineValue:args.shift();
        if(value===undefined||value==='')invalid(`${key} requires a value`);
        p[strings[key]||numbers[key]]=numbers[key]?Number(value):value;
      }else invalid(`Unknown debug option ${arg}`);
    }else positionals.push(arg);
  }
  if(method==='route'){
    const sub=positionals[0];
    if(sub==='clear'||sub==='unroute'){
      positionals.shift();
      p.action='unroute';
      if(positionals.length)p.url=positionals.shift();
    }else if(sub==='list'||sub==='routes'){
      positionals.shift();
      p.action='routes';
    }else{
      p.action='route';
      if(positionals.length)p.url=positionals.shift();
    }
    if(p.match!==undefined && p.url===undefined)p.url=p.match;
    if(p.action==='route'&&p.status!==undefined)p.status=Number(p.status);
  }else if(method==='network'){
    if(positionals.length)p.action=positionals.shift();
    p.action??='requests';
    if(p.action==='har'){if(positionals.length)p.operation=positionals.shift();if(positionals.length)p.path=positionals.shift();}
    else if(p.action==='request'&&positionals.length)p.id=positionals.shift();
    else if(['route','unroute'].includes(p.action)&&positionals.length)p.url=positionals.shift();
    if(['route','unroute'].includes(p.action)&&p.match!==undefined&&p.url===undefined)p.url=p.match;
    if(p.action==='route'&&p.status!==undefined)p.status=Number(p.status);
  }else if(['debug','trace','profiler'].includes(method)){
    if(positionals.length)p.action=positionals.shift();
    if(method!=='debug'&&positionals.length)p.path=positionals.shift();
  }
  if(positionals.length)invalid(`Unexpected debug arguments: ${positionals.join(' ')}`);
  return p;
}
