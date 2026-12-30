  ;(function(){
  const town=button('小镇',open,'town-link'), sky=document.getElementById('sky');
  sky.append(town);
  document.getElementById('garden-menu').onclick=()=>{if(!sample)closeSheet();open()};
  let demo={entries:[{id:'0',at:Date.now(),kind:'post',text:'等海风小一点，我们就去坐最后一班渡船。',art:'atlas68',comments:[]}],decor:{}};
  const pet=document.getElementById('pet');
  let drag,skip=false;
  function move(x,y){
    x=Math.max(0,Math.min(1,x));y=Math.max(0,Math.min(1,y));
    pet.style.setProperty('left',x*(sky.clientWidth-pet.offsetWidth)+'px','important');
    pet.style.setProperty('top',y*(sky.clientHeight-pet.offsetHeight)+'px','important');
    pet.style.setProperty('transform','none','important');
    pet.style.setProperty('bottom','auto','important');
    pet.style.setProperty('right','auto','important');
    if(!sample)try{localStorage.setItem('shore-pet-spot',JSON.stringify([x,y]))}catch{}
  }
  pet.style.touchAction='none';
  pet.addEventListener('pointerdown',e=>{drag=[e.clientX,e.clientY];skip=false;pet.setPointerCapture(e.pointerId)});
  pet.addEventListener('pointermove',e=>{
    if(!drag||Math.hypot(e.clientX-drag[0],e.clientY-drag[1])<8)return;
    skip=true;let r=sky.getBoundingClientRect();
    move((e.clientX-r.x-pet.offsetWidth/2)/Math.max(1,r.width-pet.offsetWidth),(e.clientY-r.y-pet.offsetHeight/2)/Math.max(1,r.height-pet.offsetHeight));
  });
  pet.addEventListener('lostpointercapture',()=>drag=null);
  pet.addEventListener('click',e=>{if(skip){skip=false;e.stopImmediatePropagation()}},true);
  if(!sample&&window.ResizeObserver)new ResizeObserver(()=>{try{const p=JSON.parse(localStorage.getItem('shore-pet-spot'));if(p&&sky.clientWidth)move(...p)}catch{}}).observe(sky);
  const fake={name:'鲸鲸',diary:[{date:'2026-12-15',text:'<!-- 感受：安静 -->在屋檐下看了一阵雨，街角飘来烤面包的味道。'}],schedule:{wake:'09:00',review:'23:00'},modules:[]};
  const demoStar={persona:{name:'鲸鲸',summary:'住在海边的伙伴',traits:[]},diary:[{id:'d',title:'一起躲过的雨',text:'屋檐下的面包店。'}],memory:[{id:'m',title:'初次见面',text:'第一次来到海边。'}],wiki:[{id:'w',title:'花岬',text:'约好一起去的灯塔。'}],notes:[],tools:[]};
  async function api(path,d){
    if(sample){
      if(path==='garden'){
        const item=demo.entries.find(e=>e.id===d?.id);
        if(d?.action==='add'){
          if(!d.text?.trim()||d.kind==='capsule'&&!(d.at>Date.now()))throw Error('请检查正文和时间');
          demo.entries.unshift({...d,id:String(Date.now()),at:d.at||Date.now(),comments:[]})
        }else if(d?.action==='decor')demo.decor[d.slot]=d.art;
        else if(d?.action==='remove')demo.entries=demo.entries.filter(x=>x!==item);
        else if(d?.action==='like')item.like=!item.like;
        else if(d?.action==='comment'&&d.text.trim())item.comments.push({text:d.text});
        return {...demo,entries:demo.entries.map(e=>({...e,hidden:e.kind==='capsule'&&e.at>Date.now()}))};
      }
      if(path==='library/home')return fake;
      if(path==='library/stars')return demoStar;
      if(path==='library/ledger')return {today:0.08,week:0.43,month:1.24,limits:{}};
      if(path==='library/models')return {items:[]};
      if(path==='library/diary-dates')return {dates:fake.diary.map(x=>x.date)};
      if(path.startsWith('library/diary?'))return fake.diary[0];
      return {};
    }
    const r=await fetch(withWorld(path),d?{method:'POST',headers:{'content-type':'application/json','x-shore-action':path==='garden'?'garden':'library'},body:JSON.stringify({...d,worldId:currentWorld()})}:{cache:'no-store'});
    if(!r.ok)throw Error((await r.json().catch(()=>({}))).error||'暂时无法读取，请检查连接');
    return r.json();
  }
  async function open(){
    if(document.querySelector('.town'))return;
    const layer=el('div','town'),shell=el('section','town-shell'),bar=el('div','t-bar'),name=el('b'),status=el('div','t-status'),view=el('main','t-view');
    let book,home={},tab='小镇',busy=false,version=0;
    layer.role='dialog';layer.setAttribute('aria-label','潮汐小镇');layer.setAttribute('aria-modal','true');
    const say=t=>{status.textContent=t};
    function close(){for(const a of layer.querySelectorAll('a[download]'))URL.revokeObjectURL(a.href);layer.remove();town.focus({preventScroll:true})}
    const back=button('‹ 小镇',()=>show('小镇')),exit=button('关闭',close);
    bar.append(back,name,exit);shell.append(bar,status,view);layer.append(shell);document.body.append(layer);exit.focus();
    layer.onkeydown=e=>{if(e.key==='Escape'){e.stopPropagation();tab==='小镇'?close():show('小镇')}};
    const row=(...kids)=>{let b=el('div','t-row');b.append(...kids);return b};
    const note=t=>el('small','t-note',t),head=t=>el('h3','',t),txt=t=>el('p','',t);
    const photo=art=>{let i=el('img');i.src=artSource(art);i.alt=artBook[art]?.alt||'';i.loading='lazy';return i};
    const field=(hint,type='area',value='')=>{const x=el(type==='area'?'textarea':'input');if(type!=='area')x.type=type;x.placeholder=hint;x.setAttribute('aria-label',hint);x.value=value;x.maxLength=3000;return x};
    const run=(label,fn,cls='')=>{let b=button(label,async()=>{if(b.disabled||busy)return;b.disabled=true;try{await fn()}catch(e){say(e.message)}finally{b.disabled=false}},cls);return b};
    const go=(a,label=a)=>run(label,()=>show(a));
    const add=(kind,text,other={})=>change({action:'add',kind,text,...other});
    const time=t=>new Date(t).toLocaleString('zh-CN',{month:'short',day:'numeric',hour:'2-digit',minute:'2-digit',hour12:false});
    const kinds={post:'动态',date:'约定',draft:'信笺',capsule:'时间胶囊',star:'星图批注',dream:'梦境',visit:'小镇足迹'};
    const clean=t=>String(t||'').replace(/<!--[\s\S]*?-->/g,'').trim();
    const mood=t=>String(t).match(/<!--\s*感受[：:]\s*([\s\S]*?)-->/)?.[1]?.trim();
    const read=t=>row(run('睡前朗读',()=>{
      if(!sample&&window.anNative?.speak)return window.anNative.speak(t);
      if(!window.speechSynthesis)throw Error('当前设备没有可用的语音服务');
      const u=new SpeechSynthesisUtterance(t);u.lang='zh-CN';u.rate=.86;window.speechSynthesis.cancel();window.speechSynthesis.speak(u)
    }),run('停止',()=>{if(!sample&&window.anNative?.speak)window.anNative.speak('');window.speechSynthesis?.cancel()}));
    async function change(d){
      busy=true;
      try{book=await api('garden',d);await show(tab);if(d.action==='ask')say('已送入 World，稍后刷新看回复')}finally{busy=false}
    }
    const entries=(...ks)=>book.entries.filter(e=>ks.includes(e.kind));
    function entry(e){
      const cell=el('article','t-card');
      cell.append(note(kinds[e.kind]+'   /   '+time(e.at)));
      const del=run('删除',()=>{if(confirm('从岸的手账中删除这一条？'))return change({action:'remove',id:e.id})});
      if(e.hidden){cell.append(head('未到开启时间'),del);return cell}
      if(e.art)cell.append(photo(e.art));
      cell.append(txt(e.text));
      const tools=row();
      if(e.kind==='post'){
        tools.append(run(e.like?'♥ 喜欢':'♡ 喜欢',()=>change({action:'like',id:e.id})),run('留言',()=>{
          let f=field('写一句留言','text');cell.append(row(f,run('保存',()=>change({action:'comment',text:f.value,id:e.id}))));f.focus()
        }));
      }
      if(!sample&&['post','draft','date'].includes(e.kind)){
        if(e.pending&&Date.now()-e.pending<900000)tools.append(note('等候回复'));
        else tools.append(run(e.kind==='draft'?'寄给伙伴':'邀请回应',()=>{if(confirm('把这条正文发给当前 World？会进入会话，可能产生模型费用。'))return change({action:'ask',id:e.id})}));
      }
      tools.append(del);cell.append(tools);
      if(e.kind==='dream'||e.kind==='draft')cell.append(read(e.text));
      if(e.failed&&!e.comments.some(x=>x.world))cell.append(note('上次未收到回复'));
      for(const c of e.comments)cell.append(txt((c.world?home.name||'伙伴':'我')+' · '+c.text));
      return cell;
    }
    function write(kind,prompt){
      const fieldBox=field(prompt),timed=['capsule','date'].includes(kind),box=el('article','t-card');
      let t=field('日期与时间','datetime-local'),art;
      box.append(fieldBox);
      if(timed)box.append(t);
      if(kind==='post'){
        const select=el('select');select.append(new Option('配一幅旅行风景（可选）',''));
        for(let r of atlas.filter(r=>!locked(r,mailState||{})))select.append(new Option(r.place,r.id));
        select.onchange=()=>art=select.value;box.append(select);
      }
      box.append(run(({date:'记下约定',capsule:'封存',post:'发布到私人动态',draft:'保存未寄信'})[kind],()=>{
        if(!fieldBox.value.trim())throw Error('先写下一点什么吧');
        const at=timed?new Date(t.value).getTime():undefined;
        if(timed&&(!at||kind==='capsule'&&at<=Date.now()))throw Error('请设置有效的开启时间');
        return add(kind,fieldBox.value,{at,art});
      },'t-main'));view.append(box);
    }
    function section(...ks){const rows=entries(...ks);if(!rows.length)view.append(note('这里还空着。'));for(let e of rows)view.append(entry(e))}
    const opened=()=>mailState?.cards.filter(c=>c.read&&c.trip)||[];
    function welcome(){
      const hour=new Date().getHours(),night=hour<6||hour>=19,diary=home.diary?.[0],rain=/下雨|雨天|阵雨|雨声/.test(diary?.text||'');
      const station=mailState?.trip?'车站':night?'家':rain?'咖啡馆':hour<11?'花园':hour<16?'咖啡馆':'车站';
      const scene=el('div','t-scene');
      scene.append(photo(night?'atlas78':rain?'atlas31':'atlas32'));
      const line=el('div','t-caption');
      line.append(el('small','',sample?'OFFLINE   /   离线样例':'SHORE    /    '+(home.name||'我的世界')),el('h2','','潮汐小镇'));
      scene.append(line);
      ['咖啡馆','花园','车站','家'].forEach((place,i)=>{
        const btn=go(({咖啡馆:'私人动态',花园:'共同日历',车站:'出游信箱',家:'海边的家'})[place],(station===place?'● ':'')+place);
        btn.className='pin pin'+i;scene.append(btn)
      });
      view.append(scene);
      const moment=el('article','t-card t-now');
      moment.append(note('小镇故事  /  '+(night?'夜晚':rain?'日记里的雨':'白天')+'   ·   虚构'),txt(({车站:'车站的长椅上搁着一只旅行袋。下一站，留给你选。',家:'窗台上留了一盏灯，今晚的故事还没有讲完。',咖啡馆:'伙伴把靠窗的椅子拉开了一点，等你写下今天的第一条动态。',花园:'伙伴在花园里埋了一颗种子，想请你挑个日子回来看看。'})[station]));
      const visited=entries('visit').some(e=>new Date(e.at).toDateString()===new Date().toDateString()&&e.art===(night?'atlas78':rain?'atlas31':'atlas32'));
      if(!visited)moment.append(run('记下这次相遇',()=>add('visit','小镇故事 · 虚构\n'+moment.querySelector('p').textContent,{art:night?'atlas78':rain?'atlas31':'atlas32'})));
      const next=entries('date').filter(e=>e.at>Date.now()).sort((a,b)=>a.at-b.at)[0];
      if(next)moment.append(go('共同日历','下次 · '+time(next.at)+'  '+next.text.slice(0,20)));
      view.append(moment);
      const grid=el('div','t-grid');
      for(const [k,art,desc] of [['生活相册','atlas35','日记与旅途'],['世界星图','atlas72','World 原生记忆'],['梦境博物馆','atlas21','把片段写成梦'],['未寄邮局','atlas30','信与时间胶囊']]){
        let b=go(k,'');b.append(photo(art),el('b','',k),note(desc));grid.append(b)
      }
      view.append(grid,row(go('聊天档案'),go('世界管理'),go('小镇足迹')));
      if(!home.name)view.append(note('尚未授权 World 生活资料。私人手账和出游仍可使用。'));
    }
    async function album(v){
      const photos=await api('library/photos?limit=60').catch(()=>({}));if(v!==version)return;
      const list=[];
      for(const p of photos.photos||[])list.push({at:Date.parse(p.savedAt)||Number(p.savedAt),pic:withWorld('library/photo?id='+encodeURIComponent(p.id)),text:p.description,label:'World 相册'});
      for(let c of opened())list.push({at:c.at,art:c.art,text:mailLine(c),label:c.trip.together?'双人旅行':'远方来信'});
      for(let d of home.diary||[])list.push({at:+new Date(d.date+'T12:00'),text:clean(d.text),label:'日记  ·  '+(mood(d.text)||'没有感受标签')});
      for(let e of entries('date','post','visit'))list.push({...e,label:kinds[e.kind]});
      const moods=(home.diary||[]).filter(d=>mood(d.text)).map(d=>d.date.slice(5)+'  '+mood(d.text));
      view.append(head('最近的感受 · 近七篇日记'),note(moods.join('   /   ')||'还没有写下感受标签。'));
      const all=el('div');
      const more=run('翻阅往期日记',async()=>{
        let res=await api('library/diary-dates'+(more.dataset.before?'?before='+more.dataset.before:''));
        if(!res.dates?.length)return say('暂时没有其他日记');
        const group=el('div','t-row');
        for(const date of res.dates)group.append(run(date,async()=>{
          const content=clean((await api('library/diary?date='+date)).text);
          const page=el('article','t-card');page.append(note(date),txt(content),read(content));group.after(page);
        }));
        more.before(group);if(res.nextCursor)more.dataset.before=res.nextCursor;else more.remove();
      });
      if(home.name)view.append(more);
      const fill=filter=>{
        all.replaceChildren();
        for(const p of list.sort((a,b)=>b.at-a.at).filter(p=>!filter||p.label.startsWith(filter))){
          const c=el('article','t-card');
          c.append(note(time(p.at)+'   /   '+p.label));
          if(p.art)c.append(photo(p.art));
          if(p.pic){const img=el('img');img.loading='lazy';img.src=p.pic;img.alt=p.text||'相册';c.append(img)}
          if(p.text)c.append(txt(p.text),read(p.text));
          all.append(c)
        }
        if(!all.children.length)all.append(note('这一页还空着，旅行归来后记得先拆信。'));
      };
      view.append(row(run('全部',()=>fill()),run('双人',()=>fill('双人旅行')),run('照片',()=>fill('World')),run('日记',()=>fill('日记'))),all);fill();
    }
    async function stars(v){
      const data=await api('library/stars');if(v!==version)return;
      const panel=el('iframe','t-stars');
      panel.title='World 世界记忆星图';
      if(sample){
        const source=/*STARS_OFFLINE*/'';
        panel.srcdoc=source.replace('/*DEMO_STARS*/null',()=>JSON.stringify(demoStar));
      }else panel.src=withWorld('atlas/starmap.html');
      const wrap=el('div','t-orbit');
      const expand=run('全屏星图',()=>{expand.textContent=wrap.classList.toggle('expanded')?'收起星图':'全屏星图'});
      wrap.append(panel,expand);view.append(wrap,note('来自 World 的原生星图。批注只保存在岸的私人手账里。'));
      const find=field('筛选星图节点','search'),results=el('div');
      const types={memory:'记忆',diary:'日记',wiki:'认识',notes:'笔记',tools:'工具'};
      const nodes=Object.entries(types).flatMap(([k,n])=>(data[k]||[]).map(e=>({...e,group:n})));
      const draw=()=>{
        results.replaceChildren();
        for(const e of nodes.filter(n=>(n.title+' '+n.text+' '+n.group).includes(find.value)).slice(0,40)){
          const details=el('details','t-card'),title=e.title||String(e.text||e.id).slice(0,32),n=field('给这颗星留一句话','text');
          const label=el('summary','',e.group+'   /   '+title);
          const ref=String(e.ref||e.id||title);
          details.append(label,txt(e.text||e.date||''),n,run('收藏并批注',()=>add('star',title+(n.value?'\n'+n.value:''),{ref})));
          results.append(details);
        }
      };
      find.oninput=draw;draw();view.append(head('收藏夹'),find);
      for(const e of entries('star'))view.append(entry(e));
      view.append(head('星图节点 · '+nodes.length),results);
    }
    function dreams(){
      const memories=[...opened().map(c=>mailLine(c)),...(home.diary||[]).map(d=>clean(d.text)),...entries('star','post').map(e=>e.text)].filter(Boolean);
      const source=el('select');
      for(const m of memories.length?memories:['海风翻动了一张还没有署名的明信片。'])source.append(new Option('梦的起点 · '+m.slice(0,23),m));
      const box=el('article','t-card');let last=-1;
      function paint(){
        let n=(last+1+Math.floor(Math.random()*8))%9;last=n;
        const art='atlas7'+n,r=atlasById[art];
        const phrase=source.value.split(/[。！？\n]/)[0].slice(0,48);
        const story='昨夜梦见「'+phrase+'」。\n'+r.line+'\n'+r.duo+'\n'+['醒来时，枕边有一小片潮湿的天空。','后来，每当我闭眼，远处都有脚步声在发亮。','清晨我拉开窗帘，看见一颗星正在抽芽。','翻到最后一页，故事恰好从今天开始。','醒来时，衣袋里还装着一张回程票。','天一亮，整座城化成窗上的一朵霜花。','醒来时，门里的潮汐还在我的耳边。','黎明之前，我们把光还给了森林。','闹钟响了，银河在床头慢慢熄灭。'][n];
        box.replaceChildren(photo(art),head(r.place),txt(story),read(story),row(run('收藏这个梦',()=>add('dream',story,{art}),'t-main'),run('再做一场',paint)));
      }
      source.onchange=paint;paint();
      view.append(note('本地虚构 · 取材于你选择的片段，不调用模型，也不写回 World。'),source,box,head('馆藏'));section('dream');
    }
    function house(){
      const gifts=atlas.filter(r=>mailState?.visits?.[r.id]&&(!mailState.cards.some(c=>c.art===r.id&&c.trip?.surprise&&!c.read)||opened().some(c=>c.art===r.id)));
      const room=el('article','t-card');
      room.append(photo(book.decor.wall||'atlas54'),head((home.name||'伙伴')+'的海边小屋'),note('岸的手绘房间  /  '+(home.room?.installed?'已安装 World 原生小屋':'未安装 World 原生小屋')));
      for(const [key,label] of Object.entries({wall:'墙面风景',desk:'书桌',bed:'床头'})){
        const s=el('select');s.append(new Option(label+' · 暂不摆放',''));
        for(let r of gifts)s.append(new Option(label+' · '+(key==='wall'?r.place:r.gift),r.id));
        s.value=book.decor[key]||'';
        s.onchange=()=>change({action:'decor',slot:key,art:s.value}).catch(e=>say(e.message));
        room.append(s)
      }
      if(!gifts.length)room.append(note('拆开旅行来信，就能把纪念物摆在这里。'));
      view.append(room,go('出游信箱','去挑下一站'));
    }
    function archive(){
      if(sample){view.append(note('连接 World 后可检索和导出岸的聊天记录。'));return}
      const q=field('在岸的聊天中搜索','search'),date=field('导出日期','date'),hits=el('div');
      const now=new Date();date.value=new Date(+now-now.getTimezoneOffset()*60000).toISOString().slice(0,10);
      const display=rows=>{
        hits.replaceChildren();
        for(let m of rows){const item=el('article','t-card');item.append(note((m.day||'')+'  '+(m.who==='me'?'我':home.name||'伙伴')),txt(m.text));hits.append(item)}
        if(!rows.length)hits.append(note('没有找到记录。'))
      };
      view.append(q,run('搜索',async()=>display((await api('history/search?q='+encodeURIComponent(q.value.trim()))).hits)),head('按天导出'),date,run('生成文本',async()=>{
        let all=[],before='',day=date.value;
        for(;;){
          const res=await api('history?limit=400&day='+day+'&beforeId='+encodeURIComponent(before));
          all=res.items.concat(all);
          if(!res.hasMore)break;
          if(!all[0]?.id||before===all[0].id)throw Error('读取中断，请重试');
          before=all[0].id;
        }
        if(!all.length)return display([]);
        const t=all.map(m=>time(m.at)+'  '+(m.who==='me'?'我':home.name||'伙伴')+'\n'+m.text).join('\n\n');
        const area=field('导出的聊天文本','area',t);area.readOnly=true;
        const save=el('a','','下载 TXT');save.href=URL.createObjectURL(new Blob([t],{type:'text/plain;charset=utf-8'}));save.download='岸-'+day+'.txt';
        hits.replaceChildren(area,row(save,run('全选复制',()=>{area.select();say(document.execCommand('copy')?'已复制':'请长按复制')})));
      }),hits);
    }
    async function manage(v){
      const [l,m]=await Promise.all([api('library/ledger'),api('library/models').catch(()=>({items:[]}))]);if(v!==version)return;
      const update=async d=>{
        if(sample)return say('样例模式不更改设置');
        await api('library/change',d);home=await api('library/home');await show(tab);say('已更新');
      };
      const cost=el('article','t-card t-bill');
      cost.append(note('家会话  /  从安装本版开始统计'),head('今日 ¥ '+l.today.toFixed(4)),txt('本周 ¥ '+l.week.toFixed(4)+'     本月 ¥ '+l.month.toFixed(4)));
      const steps=field('不限','number',l.limits.steps??''),yuan=field('不限','number',l.limits.yuan??'');
      steps.min=1;yuan.step='.01';yuan.min='.01';
      view.append(cost,head('单轮停止条件'),row(note('步数'),steps,note('元'),yuan),note('留空表示不限。每步返回用量后判断，最后一步可能使费用超过设定值。每日预算在聊天状态栏。'),run('保存单轮限制',()=>update({action:'limits',steps:steps.value?Number(steps.value):null,yuan:yuan.value?Number(yuan.value):null}),'t-main'));
      if(l.last)view.append(note('最近一次达到限制  '+time(l.last.at)));
      const wake=field('起床','time',home.schedule?.wake),review=field('回顾','time',home.schedule?.review);
      view.append(head('生活作息'),row(note('起床'),wake,note('回顾'),review),run('调整作息',()=>update({action:'schedule',wake:wake.value,review:review.value})),head('家会话模型'));
      if(m.items.length){
        const sel=el('select');
        for(const [i,p] of m.items.entries())sel.append(new Option(p.provider+' · '+p.model,String(i),false,p.provider===m.current?.provider&&p.model===m.current?.model));
        const effort=el('select');effort.setAttribute('aria-label','推理强度');
        sel.onchange=async()=>{
          const item=m.items[Number(sel.value)];effort.replaceChildren(new Option('推理强度 · 模型默认',''));
          const result=await api('library/efforts?'+new URLSearchParams(item)).catch(()=>({}));
          if(item!==m.items[Number(sel.value)])return;
          for(const id of result.efforts||[])effort.append(new Option('推理强度 · '+id,id,false,id===m.current?.reasoningEffort&&item.model===m.current?.model&&item.provider===m.current?.provider));
        };
        sel.onchange();
        view.append(sel,effort,run('空闲时切换模型',()=>update({action:'model',...m.items[Number(sel.value)],reasoningEffort:effort.value})));
      }else view.append(note('没有可选模型。请在宿主配置服务商并启动家会话。'));
      view.append(head('World 0.8.11  /  模块'),note('健康提示 '+(home.health||0)+' 项  ·  岸 0.9.1'));
      for(const p of home.modules||[]){
        const title=({cottage:'小屋',listen:'听歌',computer:'浏览器',desktop:'桌面',inbox:'信箱',foreground:'前台',wechat:'微信',qq:'QQ'})[p.name]||p.name;
        const b=row(txt(title),note(!p.available?'不可用':p.running?'运行中':p.enabled?'已开启':'已关闭'));
        if(p.available&&['cottage','listen'].includes(p.name))b.append(run(p.enabled?'关闭':'开启',()=>update({action:'module',module:p.name,enabled:!p.enabled})));
        view.append(b)
      }
    }
    async function show(key){
      const v=++version;
      tab=key;name.textContent=key==='小镇'?'岸   /   共生':key;back.style.visibility=key==='小镇'?'hidden':'visible';
      view.replaceChildren();view.scrollTop=0;say('');
      try{
        if(key==='小镇')welcome();
        if(key==='出游信箱'){close();openMail('plan');return}
        if(key==='私人动态'){
          view.append(note('只保存在当前世界的岸手账。点「邀请回应」后才会发给伙伴。'),run('刷新回复',async()=>{book=await api('garden');await show(key)}));
          write('post','今天想记住什么？');section('post')
        }
        if(key==='共同日历'){
          write('date','写下纪念日、见面或旅行计划');
          for(let e of entries('date').sort((a,b)=>a.at-b.at))view.append(head(e.at>Date.now()?'还有 '+Math.ceil((e.at-Date.now())/86400000)+' 天':'已过去 '+Math.floor((Date.now()-e.at)/86400000)+' 天'),entry(e));
        }
        if(key==='未寄邮局'){
          view.append(head('未寄信'));write('draft','不急着说出口的话…');
          view.append(head('时间胶囊'),note('到期后回到这里拆封。仅在界面和接口隐藏，存档中保留原文。'));
          write('capsule','写给未来的你');section('draft','capsule')
        }
        if(key==='世界星图')await stars(v);
        if(key==='生活相册')await album(v);
        if(key==='海边的家')house();
        if(key==='小镇足迹')section('visit','post','date','dream');
        if(key==='梦境博物馆')dreams();
        if(key==='聊天档案')archive();
        if(key==='世界管理')await manage(v);
      }catch(e){if(v===version)say(e.message)}
    }
    try{
      say('正在靠岸…');
      [book,home]=await Promise.all([api('garden'),api('library/home').catch(()=>({})),loadMail().catch(()=>{})]);
      await show('小镇');
    }catch(e){say(e.message)}
  }
  })();
