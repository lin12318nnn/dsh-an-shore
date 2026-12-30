import {existsSync,readFileSync,writeFileSync,renameSync} from 'node:fs'
import {join} from 'node:path'
import {randomUUID} from 'node:crypto'
import {routes} from './postoffice.js'
export function garden(home,clock=Date.now){
 function file(w){
   if(!/^[a-zA-Z0-9_-]{1,64}$/.test(w))throw Error()
   return join(home,'an-shore-garden-'+w+'.json')
 }
 function load(w){
   const f=file(w)
   return existsSync(f)?JSON.parse(readFileSync(f,'utf8')):{entries:[],decor:{}}
 }
 function save(w,s){
   const f=file(w)
   writeFileSync(f+'.new',JSON.stringify(s))
   renameSync(f+'.new',f)
 }
 function read(w){
   const s=load(w)
   return {...s,entries:s.entries.map(e=>e.kind==='capsule'&&e.at>clock()?{kind:e.kind,id:e.id,at:e.at,hidden:true}:e)}
 }
 function edit(w,d,ask){
   const s=load(w),k=d.kind,now=clock(),item=s.entries.find(e=>e.id===d.id)
   const str=(v,n)=>{if(typeof v!=='string'||!v.trim()||v.length>n)throw Error();return v.trim()}
   if(d.action==='add'){
     if(!['post','draft','date','capsule','star','dream','visit'].includes(k)||s.entries.length>=2000)throw Error()
     const at=['capsule','date'].includes(k)?d.at:now
     if(!Number.isSafeInteger(at)||at<1||at>8640000000000000||(k==='capsule'&&at<=now))throw Error()
     const e={id:randomUUID(),kind:k,at,text:str(d.text,3000),comments:[],like:false}
     if(d.art&&routes.some(r=>r.id===d.art))e.art=d.art
     if(k==='star')e.ref=str(d.ref,1200)
     s.entries.unshift(e)
   }else if(d.action==='decor'&&['wall','desk','bed'].includes(d.slot)){
     if(d.art&&!routes.some(r=>r.id===d.art))throw Error()
     s.decor[d.slot]=d.art||''
   }else if(item&&d.action==='remove')s.entries=s.entries.filter(e=>e!==item)
   else if(item&&!(item.kind==='capsule'&&item.at>now)){
     if(d.action==='like')item.like=!item.like
     else if(d.action==='comment'&&item.comments.length<100)item.comments.push({text:str(d.text,600),at:now})
     else if(d.action==='ask'&&['post','draft','date'].includes(item.kind)&&item.comments.length<100&&(!item.pending||now-item.pending>900000)){
       delete item.failed;item.pending=now
       save(w,s)
       try{ask('我从岸的私人手账分享了'+({post:'一条动态',date:'一个约定（'+new Date(item.at).toISOString()+'）',draft:'一封信'})[item.kind]+'。请用你平时的语气简短回应，直接给正文，不需要任何其他操作。\n'+item.text,item.id,now)}
       catch(e){delete item.pending;save(w,s);throw e}
       return read(w)
     }else throw Error()
   }else throw Error()
   save(w,s);return read(w)
 }
 function reply(w,id,stamp,text){
   const s=load(w),e=s.entries.find(e=>e.id===id)
   if(e&&e.pending===stamp){
     delete e.pending
     if(text)e.comments.push({text:String(text).slice(0,3000),world:true,at:clock()})
     else e.failed=true
     save(w,s)
   }
 }
 return {edit,read,reply}
}
