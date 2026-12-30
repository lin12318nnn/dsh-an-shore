import {existsSync, readFileSync, writeFileSync, renameSync} from 'node:fs'
import {join} from 'node:path'
import {randomUUID,randomInt} from 'node:crypto'

export const routes=JSON.parse(readFileSync(new URL('./routes.json',import.meta.url),'utf8'))
const places=Object.fromEntries(routes.map(r=>[r.id,r.place+'，'+r.alt]))
const count=s=>Object.values(s.visits).reduce((n,c)=>n+c,0)
function candidates(s){
  const open=routes.filter(r=>count(s)>=r.unlock).map(r=>r.id)
  const fresh=open.filter(key=>!s.visits[key])
  return fresh.length?fresh:open.filter(key=>key!==s.cards[0]?.art)
}
const luggage={camera:'一台胶片相机',music:'一台随身听',sketch:'一本速写本'}
export const pictures=Object.keys(places)
export const durations=[5,30,120,1440,4320]

export function tripInvitation(trip) {
  const surprise=trip.surprise
  const route=surprise?'这一次你自己挑一个地方，先别告诉我。候选有'+(trip.choices||pictures).map(k=>places[k]).join('；'):'去'+places[trip.art]
  return '我想请你出去玩一趟，'+route+'。给你带了'+luggage[trip.bag]+'，这趟玩'+trip.minutes+'分钟。'
    +(trip.together?'这次是双人票，想象我们一起旅行，给我写下一个共同的瞬间。':'')
    +(trip.visit>1&&!surprise?'这是第'+trip.visit+'次来，可以写这次的新发现。':'')
    +'可以根据心情和最近的聊天来写，别编造过去的对话。请你用平时和我说话的口吻，从旅途中给我写一张明信片，写一件与随身物品有关的小事和一句想对我说的话。'
    +(surprise?'请在第一行仅写出你选择的地点名（从候选中选一处），换行再写正文。':'只写正文。')
    +'正文约 40 到 70 个字，不需要标题、日期、图片或额外操作。岸会先替你收好，等你回来再寄给我。'
}

function empty(){return {format:2,serial:0,cards:[],visits:{},trip:null}}
function decode(s){
  if(!s || !Array.isArray(s.cards)||!Number.isSafeInteger(s.serial)||s.serial<0 ||
     s.cards.some(c=>!pictures.includes(c?.art)||!Number.isSafeInteger(c.no)||!Number.isFinite(c.at)))throw Error('Mail state corrupt')
  if(s.format===2){
    if(!s.visits || s.trip && (!pictures.includes(s.trip.art)||!Object.hasOwn(luggage,s.trip.bag)
      ||typeof s.trip.id!=='string'|| !Number.isFinite(s.trip.back)||!Number.isFinite(s.trip.depart)
      ||s.trip.back<=s.trip.depart||!durations.includes(s.trip.minutes)))throw Error('Trip state corrupt')
    return s
  }
  // A 0.5 mailbox may already be past its old due date. Never run the old scheduler.
  if(s.format===undefined && [0,1,3,7].includes(s.period))return {...empty(),serial:s.serial,cards:s.cards}
  throw Error('Unrecognized mail state')
}

function compactLetter(value) {
  if(typeof value!=='string')return ''
  const text=value.replace(/\s+/gu,' ').trim()
  if(!text||/\[\[(?:img|file|表情|语音):/u.test(text))return ''
  const chars=Array.from(text)
  if(chars.length<=98)return text
  const head=chars.slice(0,96).join('')
  const end=Math.max(...['。','！','？'].map(x=>head.lastIndexOf(x)))
  return end>=36 ? head.slice(0,end+1) : head+'…'
}

// One persisted journey per world. The sealed text is deliberately not in the public trip.
export function openOffice(home,announce,time=Date.now) {
  const files=new Map()
  const file=id=>join(home,'an-shore-travel-'+id+'.json')
  const legacy=id=>join(home,'an-shore-post-'+id+'.json')
  function commit(id,data){
    const temp=file(id)+'.new'
    writeFileSync(temp,JSON.stringify(data)+'\n','utf8')
    renameSync(temp,file(id))
    files.set(id,data)
    return data
  }
  function load(id){
    if(!/^[a-zA-Z0-9_-]{1,64}$/.test(id))throw Error('Invalid world')
    if(files.has(id))return files.get(id)
    let state=empty()
    const target=file(id)
    const from=existsSync(target)?target:legacy(id)
    if(existsSync(from)){
      const raw=JSON.parse(readFileSync(from,'utf8'))
      state=decode(raw)
      // Only the new file is written. The original 0.5 archive remains usable on rollback.
      if(from!==target || raw.format!==2)commit(id,state)
    }
    files.set(id,state)
    return state
  }
  function current(id){
    const s=load(id), t=s.trip
    if(!t||time()<t.back)return s
    const card={no:s.serial+1,at:t.back,art:t.art,read:false,star:false,trip:t,
      source:s.letter?'world':'shore',...(s.letter?{text:s.letter}:{})}
    const cards=[card,...s.cards].filter((c,i)=>i<180 || c.star)
    const state=commit(id,{format:2,serial:card.no,trip:null,cards,visits:{...s.visits,[t.art]:(s.visits[t.art]||0)+1}})
    announce(id,'postcard',card.no)
    return state
  }
  function get(id){
    const {letter,...view}=current(id)
    if(view.trip?.surprise)view.trip={...view.trip,art:'surprise',choices:view.trip.choices||candidates(view)}
    if(view.trip?.mid)view.trip={...view.trip,mid:view.trip.mid.filter(m=>m.at<=time())}
    return {...view,now:time()}
  }
  function edit(id,data,name='伙伴'){
    const s=current(id)
    if(data?.action==='depart'){
      if(!Number.isSafeInteger(data.serial)||!durations.includes(data.minutes)||
         !(pictures.includes(data.art)||data.art==='surprise')||typeof data.bag!=='string'||
         !Object.hasOwn(luggage,data.bag)||typeof data.writer!=='boolean')return null
      // The serial guards retries even if a delayed request arrives *after* the original return.
      if(s.trip||data.serial!==s.serial)throw Object.assign(Error('行程已更新，请查看最新状态'),{conflict:true})
      if(data.together!==undefined&&typeof data.together!=='boolean')return null
      if(data.art!=='surprise'&&routes.find(r=>r.id===data.art).unlock>count(s))return null
      const pool=candidates(s)
      const choices=[]
      const ordinary=pool.filter(k=>!['atlas76','atlas77','atlas78'].includes(k))
      const candidatesNow=(ordinary.length&&randomInt(100)>0?ordinary:pool).slice()
      while(candidatesNow.length&&choices.length<8)choices.push(...candidatesNow.splice(randomInt(candidatesNow.length),1))
      const art=data.art==='surprise'?choices[0]:data.art
      const now=time()
      const trip={id:randomUUID(),art,visit:(s.visits[art]||0)+1,together:data.together===true,bag:data.bag,minutes:data.minutes,depart:now,
        back:now+data.minutes*60000,writer:data.writer,surprise:data.art==='surprise',name}
      if(trip.surprise){trip.choices=choices;trip.choices.sort()}
      if(trip.minutes>=1440){
        const options=routes.filter(r=>!r.unlock&&r.id!==art&&!choices.includes(r.id))
        const n=trip.minutes===1440?2:5
        trip.mid=Array.from({length:n},(_,i)=>({art:options.splice(randomInt(options.length),1)[0].id,at:now+Math.round((trip.back-now)*(i+1)/(n+1))}))
      }
      commit(id,{...s,trip})
      announce(id,'depart',trip.id)
      return get(id)
    }
    if(['read','star'].includes(data?.action)&&s.cards.some(c=>c.no===data.no)&&typeof data.value==='boolean'){
      commit(id,{...s,cards:s.cards.map(c=>c.no!==data.no?c:{...c,[data.action]:data.value})})
      return get(id)
    }
    return null
  }
  function seal(id,tripId,value){
    const s=current(id)
    if(!s.trip?.writer||s.trip.id!==tripId||s.letter||typeof value!=='string')return false
    let trip=s.trip
    if(trip.surprise){
      const [first,...rest]=value.trim().split(/\r?\n/)
      const art=candidates(s).find(key=>!trip.mid?.some(m=>m.art===key)&&first.replace(/[【】「」《》*#：:\s]/g,'')===places[key].split('，')[0])
      if(!art)return false
      trip={...trip,art,visit:(s.visits[art]||0)+1}
      value=rest.join(' ')
    }
    const letter=compactLetter(value)
    if(!letter)return false
    commit(id,{...s,trip,letter})
    return true
  }
  return {get,edit,seal}
}

// Put a timer only on existing journeys. On resume after sleep the persisted deadline wins.
export function tripClock(office, time=Date.now, later=setTimeout, cancel=clearTimeout, warn=()=>{}){
  const timers=new Map()
  let closed=false
  function arm(id){
    if(closed)return
    if(timers.has(id))cancel(timers.get(id))
    timers.delete(id)
    let ms
    try{
      const t=office.get(id).trip
      if(!t)return
      ms=Math.max(1,t.back-time())
    }catch{warn();ms=30000}
    const handle=later(()=>arm(id),Math.min(ms,2147483647))
    handle.unref?.()
    timers.set(id,handle)
  }
  return {arm,close(){closed=true;for(const h of timers.values())cancel(h);timers.clear()}}
}

// Per-world long polling. The first request aligns to the head. On reconnect after a
// process restart the epoch, not the old sequence number, identifies the new queue.
export function createFeed() {
  const channels=new Map(),epoch=randomUUID()
  const channel=id=>{
    if(!channels.has(id))channels.set(id,{seq:0,events:[],waiting:new Set()})
    return channels.get(id)
  }
  function emit(id,type,ref) {
    const ch=channel(id)
    ch.events.push({seq:++ch.seq,at:Date.now(),type,ref})
    if(ch.events.length>80)ch.events.shift()
    for(const wake of [...ch.waiting])wake()
  }
  function read(id,params,res,send) {
    const ch=channel(id)
    const initial=!params.has('since')
    const cursor=initial ? ch.seq : params.get('epoch')!==epoch ? 0 : Math.max(0,Number(params.get('since'))||0)
    const seconds=Math.min(24,Math.max(0,Number(params.get('wait'))||0))
    let timer,done=false
    function detach(){
      done=true
      clearTimeout(timer)
      ch.waiting.delete(finish)
      res.removeListener('close',detach)
    }
    function finish(){
      if(done)return
      detach()
      if(!res.destroyed)send(res,200,{epoch,cursor:ch.seq,events:ch.events.filter(e=>e.seq>cursor)})
    }
    if(initial||!seconds||cursor!==ch.seq||params.get('epoch')!==epoch)return finish()
    if(ch.waiting.size>=64)return send(res,429,{error:'等待连接已满'})
    ch.waiting.add(finish)
    res.once('close',detach)
    timer=setTimeout(finish,seconds*1000)
    timer.unref?.()
  }
  function close(){for(const ch of channels.values())for(const wake of [...ch.waiting])wake()}
  return {emit,read,close}
}

