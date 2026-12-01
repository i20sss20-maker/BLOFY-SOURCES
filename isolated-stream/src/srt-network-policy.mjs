import {isIPv4} from 'node:net';
// Literal unicast IPv4 only; no DNS, wildcard, multicast or link-local.
// No firewall is modified by this policy.
export function isSrtHostAddress(s){
 if(typeof s!=='string'||!isIPv4(s))return false;
 const [a,b]=s.split('.').map(Number);
 return a>0&&a<224&&!(a===169&&b===254)&&s!=='255.255.255.255';
}
export function createSrtNetworkPolicy({localAddress,peerAddress,minPort,maxPort}={}){
 if(!isSrtHostAddress(localAddress)||!isSrtHostAddress(peerAddress)||localAddress===peerAddress||
  !Number.isInteger(minPort)||!Number.isInteger(maxPort)||minPort<1024||maxPort>65535||
  maxPort<minPort||maxPort-minPort>=64)throw Error('srt_network_policy_invalid');
 const rows=new Map(),used=new Set();
 function reserve(id){
  if(typeof id!=='string'||!id||rows.has(id))return null;
  for(let p=minPort;p<=maxPort;p++)if(!used.has(p)){rows.set(id,p);used.add(p);return p}
  return null;
 }
 function release(id){if(!rows.has(id))return false;used.delete(rows.get(id));rows.delete(id);return true}
 return Object.freeze({addresses:Object.freeze({localAddress,peerAddress}),minPort,maxPort,reserve,release,
  stats:()=>({occupied:rows.size,capacity:maxPort-minPort+1})});
}
